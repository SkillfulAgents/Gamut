/**
 * A session's wait on a script it left running on this machine. The row's id
 * is the script's job id. It closes when the script ends, and the session is
 * told how; stopping the wait stops the script.
 */
import { randomUUID } from 'crypto'
import { agents } from '@shared/lib/agent-actor'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { background } from '@shared/lib/background'
import { automatedSender } from '@shared/lib/container/types'
import { captureException } from '@shared/lib/error-reporting'
import type { WaitKindSpec } from '@shared/lib/services/session-waits/kinds'
import { announceWait, lookAgainSoon, sendFinishNotice, underWaitClaim } from '@shared/lib/services/session-waits/notice-delivery'
import { sessionWaits, waiterKey, waiterOf, type SessionWait, type WaitNotice } from '@shared/lib/session-waits'
import { scriptNotice, SCRIPT_TITLE } from '@shared/lib/tools/request-script-run/script-job-message'
import { findScriptJob, markScriptTold, runningScriptJobs, stopScriptJob, wasScriptTold, type ScriptJob } from './script-jobs'

type ScriptWait = SessionWait<'host-script'>

/** The session waits on the script from here on. False when the row could not be written: it will not be told. */
export async function openScriptWait(job: ScriptJob): Promise<boolean> {
  const event = { kind: 'host-script', agentSlug: job.agentSlug }
  try {
    const wait = await sessionWaits.open({
      waiter: waiterOf(job),
      on: { kind: 'host-script', jobId: job.id, toolUseId: job.toolUseId, ...(job.label && { label: job.label }) },
      since: job.startedAt,
    }, job.id)
    trackServerEvent('session_wait', { outcome: 'opened', ...event })
    await announceWait(wait)
    return true
  } catch (error) {
    captureException(error, { tags: { area: 'host-scripts', op: 'open-wait' } })
    trackServerEvent('session_wait', { outcome: 'open_failed', ...event })
    return false
  }
}

/** How the script ended, as its session is told. No job: the app closed while it ran. */
export function scriptEndNotice(wait: ScriptWait, job: ScriptJob | undefined): WaitNotice {
  const { jobId, label } = wait.on
  const ending = job?.ending
  return {
    text: scriptNotice(jobId, label, ending, job?.output()),
    outcome: !ending ? 'lost' : ending.stoppedBy ? 'cancelled' : ending.exitCode === 0 ? 'completed' : 'failed',
  }
}

/** The script ended: its session is told, once, and the wait closes. */
export async function tellScriptEnded(jobId: string): Promise<void> {
  try {
    const wait = await sessionWaits.get(jobId)
    // Stopped: the row went first, and whoever stopped it says so.
    if (!wait) return
    const held = await underWaitClaim(wait, async (actor, row) => {
      const over = await sendFinishNotice(actor, row, async () => scriptEndNotice(row as ScriptWait, findScriptJob(jobId)))
      if (over) markScriptTold(jobId)
    })
    if (!held) await lookAgainSoon()
  } catch (error) {
    captureException(error, { tags: { area: 'host-scripts', op: 'wait-notice' }, extra: { jobId } })
    await lookAgainSoon()
  }
}

/**
 * The person stopped this script. The agent expects to hear when it ends, so
 * it is told without starting a turn: now if it is working, else with whatever
 * is said to it next. An agent that is asleep is left asleep.
 */
async function tellStoppedByUser(wait: ScriptWait): Promise<void> {
  const { agentSlug, sessionId } = wait.waiter
  const { jobId } = wait.on
  try {
    const actor = await agents.get(agentSlug)
    if (!actor || (await actor.container.status()).status !== 'running') return
    // The notice of its own end may have been on its way when Stop came: whoever sends that holds the claim until it went.
    const claim = await actor.locks.acquire(`wait:${wait.id}`)
    try {
      if (wasScriptTold(jobId)) return
      await actor.messages.deliver({
        sessionId,
        content: (wait.notice ?? scriptEndNotice(wait, findScriptJob(jobId))).text,
        uuid: randomUUID(),
        options: { shouldQuery: false },
        context: { sender: automatedSender(wait.id) },
      })
    } finally {
      await actor.locks.release(`wait:${wait.id}`, claim)
    }
    // No turn starts, so nothing else tells the session's open windows of the new message.
    await actor.messages.broadcastEvent(sessionId, { type: 'messages_updated' })
  } finally {
    markScriptTold(jobId)
  }
}

/** The scripts stopped with everything else in their session, by its key, until that stop is through. */
const stoppedWithSession = new Map<string, Array<{ wait: ScriptWait; gone: Promise<void> }>>()

/** Waits on a script running on this machine, as `session-waits/kinds.ts` lists the kinds. */
export const hostScriptWaits: WaitKindSpec<'host-script'> = {
  describe: ({ on, since }) => ({
    title: SCRIPT_TITLE,
    waitingFor: 'a script on your machine',
    detail: on.label,
    stopEndsWork: true,
    toolUseId: on.toolUseId,
    openedAt: new Date(since).toISOString(),
  }),
  look: async (waits) => {
    for (const { notice, on } of waits) {
      const job = findScriptJob(on.jobId)
      // Running, or its call is about to be answered with how it ended.
      if (!notice && job && !(job.ending && job.inBackground)) continue
      await tellScriptEnded(on.jobId)
    }
  },
  // Not waited for: a script that ignores being asked takes seconds to go.
  stopped: (wait, withSession) => {
    const gone = stopScriptJob(wait.on.jobId, 'user')
    if (withSession) {
      const key = waiterKey(wait.waiter)
      stoppedWithSession.set(key, [...stoppedWithSession.get(key) ?? [], { wait, gone }])
    } else {
      background(gone.then(() => tellStoppedByUser(wait)), { name: 'host-scripts.tell-stopped' })
    }
  },
  sessionStopped: (waiter) => {
    const key = waiterKey(waiterOf(waiter))
    const scripts = stoppedWithSession.get(key) ?? []
    stoppedWithSession.delete(key)
    for (const { wait, gone } of scripts) background(gone.then(() => tellStoppedByUser(wait)), { name: 'host-scripts.tell-stopped' })
  },
  // By the jobs, not the rows: one whose row could not be written is the deleted session's too.
  waiterDeleted: (waiter) => {
    for (const job of runningScriptJobs(waiter)) background(stopScriptJob(job.id, 'user').then(() => markScriptTold(job.id)), { name: 'host-scripts.stop-deleted' })
  },
}
