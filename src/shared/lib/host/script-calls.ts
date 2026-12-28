/**
 * Host scripts as agents call them. A script that ends soon answers its call;
 * one that does not moves to the background, where the session waits on it and
 * is told when it ends. Nothing here keeps the agent awake.
 */
import type { HostScriptCall, HostScriptResult } from '@shared/lib/agent-actor/host-port'
import { background } from '@shared/lib/background'
import { sessionWaits } from '@shared/lib/session-waits'
import { closeWait } from '@shared/lib/services/session-waits/notice-delivery'
import { scriptLabel, scriptStatus } from '@shared/lib/tools/request-script-run/script-job-message'
import { findScriptJob, forgetScriptJob, markScriptTold, runningScriptJobs, startScriptJob, stopScriptJob, type ScriptJob, type ScriptOwner } from './script-jobs'
import { openScriptWait, scriptEndNotice, tellScriptEnded } from './script-waits'

/** How long a call waits for its script before the script moves to the background. */
export const FOREGROUND_MS = 30_000
/** Asked for the background, a script still has this long to fail or finish in its call: a typo needs no notice. */
export const BACKGROUND_GRACE_MS = 1_000

async function endsWithin(job: ScriptJob, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([job.ended, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })])
  clearTimeout(timer)
}

/**
 * Run a script the user approved. A script that fails still resolves: its exit
 * code and output are the result. `patienceMs`: how long the call waits.
 */
export async function runScriptCall(call: HostScriptCall, patienceMs: number = call.background ? BACKGROUND_GRACE_MS : FOREGROUND_MS): Promise<HostScriptResult> {
  const job = startScriptJob({ ...call, label: scriptLabel(call.explanation) })
  await endsWithin(job, patienceMs)
  if (!job.ending) job.notified = await openScriptWait(job)
  // By now, or while the row was being written: the call has the whole result, and there is nothing to tell later.
  if (job.ending) {
    if (job.notified) await dropScriptWait(job.id)
    forgetScriptJob(job.id)
    return { status: 'ended', exitCode: job.ending.exitCode, ...job.output() }
  }
  job.inBackground = true
  // Whoever stops a script says so itself.
  job.onEnd = () => {
    if (!job.ending?.stoppedBy) background(tellScriptEnded(job.id), { name: 'host-scripts.ended' })
  }
  return { status: 'running', jobId: job.id, notified: job.notified, ...(call.background ? {} : { movedAfterMs: patienceMs }), ...job.output() }
}

/**
 * The call is over. Its script stops if the call was still waiting for it (a
 * Stop, a dead runtime), so none runs that nobody knows of. One already in the
 * background is the session's by then, and runs on, unless the agent was never
 * told of it (`unheard`).
 */
export async function endScriptCall(call: ScriptOwner & { toolUseId: string; unheard?: boolean }): Promise<void> {
  for (const job of runningScriptJobs({ agentSlug: call.agentSlug, sessionId: call.sessionId, toolUseId: call.toolUseId })) {
    if (job.inBackground && !call.unheard) continue
    if (job.inBackground) await dropScriptWait(job.id)
    await stopScriptJob(job.id, 'user')
    markScriptTold(job.id)
  }
}

/** Closes the session's wait on the script: nothing will be told of it. */
async function dropScriptWait(jobId: string): Promise<void> {
  const wait = await sessionWaits.get(jobId)
  if (wait) await closeWait(wait)
}

/** get_host_script: the script's state and output, or null when this session has no such script. */
export function readScript(owner: ScriptOwner, jobId: string): string | null {
  const job = findScriptJob(jobId, owner)
  return job ? statusOf(job) : null
}

/** stop_host_script: stops it and says how it ended. The agent reads that here, so it gets no notice. */
export async function stopScriptForAgent(owner: ScriptOwner, jobId: string): Promise<string | null> {
  const job = findScriptJob(jobId, owner)
  if (!job) return null
  if (!job.ending) {
    await dropScriptWait(jobId)
    await stopScriptJob(jobId, 'agent')
    markScriptTold(jobId)
  }
  return statusOf(job)
}

function statusOf(job: ScriptJob): string {
  return scriptStatus({ jobId: job.id, label: job.label, ranMs: Date.now() - job.startedAt, ending: job.ending, notified: job.notified }, job.output())
}

/**
 * The app is quitting, or being reset: no script outlives it, where nobody
 * could see or stop it. Each session's notice is stored on its wait, and goes
 * after the next start.
 */
export async function stopAllScripts(): Promise<void> {
  await Promise.all(runningScriptJobs().map(async (job) => {
    await stopScriptJob(job.id, 'quit')
    if (!job.inBackground) return
    const wait = await sessionWaits.get(job.id)
    if (wait?.on.kind !== 'host-script' || wait.notice) return
    await sessionWaits.update(wait.id, { ...wait, notice: scriptEndNotice({ ...wait, on: wait.on }, job) })
  }))
}
