/**
 * What a session waiting on a session it invoked hears: a pause note, or the
 * finish notice. Each starts its turn as a wake does. The host looks at the
 * callee when it settles, when a wait the callee held ends, when the waiter's
 * session is read, and once after start (`judgeCallee`).
 */
import { randomUUID } from 'crypto'
import { agents, type AgentReference } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import type { SessionLiveState } from '@shared/lib/agent-actor/types'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { background } from '@shared/lib/background'
import { isBackgroundWorkInitialized, taskManager } from '@shared/lib/background-work'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { withClaim } from '@shared/lib/scheduler/wake-delivery'
import { getPendingWakeForSession } from '@shared/lib/services/scheduled-task-service'
import { PARKED_CALL_KINDS } from '@shared/lib/tools/requests/request-schema'
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'
import {
  judgeCallee,
  sessionWaits,
  settleOutcomeOf,
  type AgentSessionWait,
  type AgentSessionWaitData,
  type CalleeLook,
  type CalleeVerdict,
  type PauseCause,
  type SessionRef,
  type SettleOutcome,
  type WaitOutcome,
} from '../session-waits'
import { readLastAssistantReply, type LastAssistantReply } from './sync-wait'

/** The note invoke_agent returns when a wait opened. */
export const INVOKE_WAIT_NOTE =
  'The target agent is working on this prompt. You will be notified in this session when it finishes, with its last message. ' +
  'Do not poll get_agent_session_transcript or sleep while you wait.'

/** The note invoke_agent returns when the prompt went but no wait opened. */
export const INVOKE_NO_WAIT_NOTE =
  'The prompt was delivered, but this session will not be notified when the target finishes. ' +
  'Read the session\'s transcript later with get_agent_session_transcript. Do not invoke again: that would start a duplicate run.'

/** The task that looks at every open wait's callee: once after start, and again after a notice that could not go. */
export const SESSION_WAITS_SWEEP_TASK = 'agent.session-waits-sweep'
const SWEEP_RETRY_MS = 60_000
/** How soon a look that found another holding the wait's claim tries again, with what it saw. */
const CONTENDED_RETRY_MS = 5_000

const PAUSE_REASONS: Record<Exclude<PauseCause, 'wake'>, string> = {
  wait: 'it is waiting on another agent',
  person: 'it is waiting for a person',
}

function heldCards(live: SessionLiveState, sessionId: string): string[] {
  return live.openRequests.filter((request) => PARKED_CALL_KINDS.has(request.kind) && request.scope.sessionId === sessionId).map((request) => request.id)
}

function openAsks(live: SessionLiveState, sessionId: string): string[] {
  return live.openRequests.filter((request) => request.scope.sessionId === sessionId).map((request) => request.id)
}

/** What a wait on a continued session counts from, read before the prompt goes: its last reply and the requests it has open. */
export async function calleeBaseline(callee: AgentReference, sessionId: string): Promise<Pick<AgentSessionWaitData, 'replyBoundary' | 'cardsBefore'>> {
  const [reply, live] = await Promise.all([callee.messages.findLastEntry(sessionId, { kind: 'assistant' }), callee.sessions.live(sessionId)])
  return { ...(reply ? { replyBoundary: reply.uuid } : {}), cardsBefore: openAsks(live, sessionId) }
}

/**
 * Opens the waiter's wait once the callee has the prompt, then looks at the
 * callee once: it may have settled before the row existed. False when no row
 * opened: the prompt went, so the invoke succeeds without a notice rather
 * than invite a duplicate run.
 */
export async function openCalleeWait(wait: Omit<AgentSessionWaitData, 'noted'>): Promise<boolean> {
  const callee = await agents.require(wait.on.agentSlug)
  try {
    await sessionWaits.open({ ...wait, noted: [] })
  } catch (error) {
    captureException(error, { tags: { area: 'x-agent', op: 'open-wait' } })
    return false
  }
  // Counted when it opens only, as a schedule is when it is created.
  trackServerEvent('session_wait', { outcome: 'opened', agentSlug: wait.waiter.agentSlug, targetAgentSlug: wait.on.agentSlug })
  background(async () => {
    await announceWaits(wait.waiter)
    // Idle with a reply newer than the prompt: its settle went out before the row existed, and
    // this look answers it. Idle with none has not started, as session-run.ts's waitForSettle reads it.
    const replied = await readLastAssistantReply(callee, wait.on.sessionId, { boundaryUuid: wait.replyBoundary, attempts: 1 })
    await lookAtCallee(wait.on, replied ? 'completed' : undefined)
  }, { name: 'session-waits.open-look' })
  return true
}

/** A session event: the callee settled, started waiting on a person, or a call it held on a card was decided. */
export async function afterCalleeEvent(event: { type: string; agentSlug: string; sessionId: string; outcome?: unknown; terminalReason?: unknown }): Promise<void> {
  const settled = settleOutcomeOf(event)
  if (!settled && event.type !== 'session_input_provided' && event.type !== 'session_awaiting_input') return
  await lookAtCallee({ agentSlug: event.agentSlug, sessionId: event.sessionId }, settled)
}

/** The waiter's session was read: a callee lost meanwhile answers now. */
export async function recheckWaiter(held: AgentSessionWait[]): Promise<void> {
  for (const wait of held) await lookAtCallee(wait.on)
}

/** Every open wait's callee: once after start, and when a notice asked to be tried again. */
export async function sweepWaits(): Promise<void> {
  const callees = new Map((await sessionWaits.all()).map((wait) => [`${wait.on.agentSlug}/${wait.on.sessionId}`, wait.on]))
  for (const on of callees.values()) await lookAtCallee(on)
}

/**
 * A session, or with no session id an agent, was deleted: its own waits go,
 * and whoever waited on it hears `deleted`.
 */
export async function closeWaitsOf(agentSlug: string, sessionId?: string): Promise<void> {
  const waits = sessionId
    ? [...await sessionWaits.heldBy({ agentSlug, sessionId }), ...await sessionWaits.waitingOn({ agentSlug, sessionId })]
    : await sessionWaits.touching(agentSlug)
  for (const wait of waits) {
    const deletedWaiter = wait.waiter.agentSlug === agentSlug && (!sessionId || wait.waiter.sessionId === sessionId)
    if (deletedWaiter) await closeWait(wait)
    // Sent in the background: a delete never waits on waking the waiter.
    else background(() => deliverWait(wait.id, { kind: 'finished', outcome: 'deleted' }), { name: 'session-waits.deleted-notice' })
  }
}

/**
 * The person stopped the waiter's waits: they close and the waiter hears
 * nothing. A callee the waiter's invoke created that no other session waits
 * on is stopped too, as a stop of everything (its own waits included), if the person may use its agent
 * (`mayStopCallee`). Any other runs on. The waiter may itself be a
 * callee paused on these waits, so it is looked at again. With `waitId`, only
 * that wait, and only if the waiter holds it. True when a wait closed.
 */
export async function stopWaitsOf(waiter: SessionRef, mayStopCallee: (agentSlug: string) => Promise<boolean>, waitId?: string): Promise<boolean> {
  const closed: AgentSessionWait[] = []
  for (const wait of await sessionWaits.heldBy(waiter)) {
    if (waitId && wait.id !== waitId) continue
    if (!(await closeWait(wait))) continue
    closed.push(wait)
  }
  if (closed.length === 0) return false
  const stillWaiting = (await Promise.all(closed.map((wait) => sessionWaits.waitingOn(wait.on)))).flat()
  for (const on of calleesToStop(closed, stillWaiting)) {
    // One callee that cannot be stopped does not keep the others, or the look at the waiter, from happening.
    try {
      const callee = await agents.get(on.agentSlug)
      if (!callee || !(await mayStopCallee(on.agentSlug))) continue
      // As a person's stop of everything on it: its own waits and the callees they created go first.
      await stopWaitsOf(on, mayStopCallee)
      await callee.messages.stop(on.sessionId, { scope: 'all', denyReviews: true })
    } catch (error) {
      captureException(error, { tags: { area: 'x-agent', op: 'stop-callee' }, extra: { agentSlug: on.agentSlug } })
    }
  }
  await lookAtCallee(waiter)
  return true
}

/** The callees a stop of these waits ends: the ones their waiter's invoke created, that no remaining wait is on. */
export function calleesToStop(closed: Array<Pick<AgentSessionWaitData, 'on' | 'createdCallee'>>, remaining: Array<Pick<AgentSessionWaitData, 'on'>>): SessionRef[] {
  const key = ({ agentSlug, sessionId }: SessionRef) => `${agentSlug}/${sessionId}`
  const waitedOn = new Set(remaining.map((wait) => key(wait.on)))
  return closed.filter((wait) => wait.createdCallee && !waitedOn.has(key(wait.on))).map((wait) => wait.on)
}

/**
 * Looks at the callee for the sessions waiting on it: after its settle
 * (`settled`), or when a wait it held ended. A finish notice already composed
 * is sent as it is, without looking again.
 */
export async function lookAtCallee(on: SessionRef, settled?: SettleOutcome): Promise<void> {
  const waits = await sessionWaits.waitingOn(on)
  if (waits.length === 0) return
  const look = waits.every((wait) => wait.notice) ? undefined : await calleeLook(on)
  for (const wait of waits) {
    if (wait.notice || !look) {
      await deliverWait(wait.id, undefined)
      continue
    }
    const verdict: CalleeVerdict = look === 'deleted' ? { kind: 'finished', outcome: 'deleted' } : judgeCallee(wait, look, settled, Date.now())
    // Idle inside the lost rule's minute: no event will come, so the sweep looks again and the rule fires.
    if (verdict.kind === 'running' && look !== 'deleted' && !look.running) await lookAgainSoon()
    await deliverWait(wait.id, verdict)
  }
}

async function calleeLook(on: SessionRef): Promise<CalleeLook | 'deleted'> {
  const actor = await agents.get(on.agentSlug)
  const session = actor && await actor.sessions.get(on.sessionId)
  if (!actor || !session) return 'deleted'
  const [live, wake, ownWaits] = await Promise.all([
    actor.sessions.live(on.sessionId),
    getPendingWakeForSession(on.agentSlug, on.sessionId),
    sessionWaits.heldBy(on),
  ])
  return {
    running: live.isActive,
    asks: live.isActive && live.isAwaitingInput ? openAsks(live, on.sessionId) : [],
    lastActivityAt: session.lastActivityAt.getTime(),
    waits: [
      ...(wake ? [{ cause: 'wake' as const, openedAt: wake.createdAt.getTime(), resumesAt: wake.nextExecutionAt.getTime() }] : []),
      ...ownWaits.map((own) => ({ cause: 'wait' as const, openedAt: own.createdAt.getTime() })),
    ],
    cards: heldCards(live, on.sessionId),
  }
}

/**
 * The one deliverer of a wait's notices, every row write under the wait's
 * claim, as `deliverSessionWake` delivers a wake. It re-reads the row; a
 * pause sends one note per new cause, then records it; a finish composes its
 * notice once, saying so if the reply cannot be read, and stores it, and
 * every try sends that stored notice. A row Stop deleted meanwhile sends
 * nothing. Delivered: a receipt, with its event, then the row goes, so a
 * failed delete is retried as a delete. A failure is classed by what the
 * delivery says (`deliveryFailure`): unreachable is tried again by the sweep
 * for a wake's retry window, counted from the first failed send (a pause note
 * past it is recorded as given); refused or possibly delivered is not sent
 * again. A look that finds another holding the claim tries again shortly
 * with the verdict it reached.
 */
async function deliverWait(id: string, verdict: CalleeVerdict | undefined): Promise<void> {
  if (verdict?.kind === 'running') return
  try {
    const row = await sessionWaits.get(id)
    if (!row) return
    // The waiter's agent is gone: nothing holds its claim, and nobody is left to tell.
    if (!(await agents.get(row.waiter.agentSlug))) {
      await closeWait(row)
      return
    }
    const result = await withClaim(row.waiter.agentSlug, `wait:${id}`, async (actor) => {
      let wait = await sessionWaits.get(id)
      if (!wait) return
      const { waiter, on } = wait
      // Its notice went, or may have, and only the delete failed: delete, never send again.
      if (wait.delivered || !(await actor.sessions.metadata(waiter.sessionId))) {
        await closeWait(wait)
        return
      }
      const save = async (changes: Partial<AgentSessionWaitData>) => {
        wait = { ...wait!, ...changes }
        return sessionWaits.update(id, wait)
      }
      // A host notice joins the waiter's turn without settling the asks it has open. Stop deletes
      // the row outside this claim: a wait it closed while the notice was composed sends nothing.
      const deliver = async (content: string) => {
        if (!(await sessionWaits.get(id))) return false
        await actor.messages.deliver({ sessionId: waiter.sessionId, content, uuid: randomUUID(), options: { shouldQuery: true }, cancelAwaiting: false, keepOpenRequests: true })
        return true
      }
      try {
        if (!wait.notice && verdict?.kind === 'paused') {
          const fresh = verdict.causes.filter((cause) => !wait!.noted.includes(cause))
          if (fresh.length === 0) return
          try {
            if (!(await deliver(pauseNotice(on, (await agents.get(on.agentSlug))?.name, fresh, verdict.resumesAt)))) return
          } catch (error) {
            captureException(error, { tags: { area: 'x-agent', op: 'wait-notice' }, extra: { waitId: id } })
            const failure = deliveryFailure(error)
            // Certainly not sent: its causes stay unnoted and the sweep tries again, for a window. Refused or possibly sent: noted, never sent twice.
            if ((!failure || failure.code === 'unavailable') && (await retryInWindow(wait))) return
          }
          // Noted: a later notice that fails counts its own window, as the finish notice does.
          await save({ noted: [...wait.noted, ...fresh], firstFailedAt: undefined })
          return
        }
        if (!wait.notice && verdict?.kind === 'finished') {
          // Composed once with the outcome heard: a reply that cannot be read is said so, never a reason to judge again.
          let reply: LastAssistantReply | null = null
          let unread = false
          let callee: Awaited<ReturnType<typeof agents.get>> | undefined
          try {
            callee = await agents.get(on.agentSlug)
          } catch (error) {
            // The notice names the slug instead: a failed lookup never costs the outcome heard.
            captureException(error, { tags: { area: 'x-agent', op: 'wait-reply' }, extra: { waitId: id } })
            unread = verdict.outcome !== 'deleted'
          }
          if (callee && verdict.outcome !== 'deleted') {
            try {
              reply = await readLastAssistantReply(callee, on.sessionId, { boundaryUuid: wait.replyBoundary })
            } catch (error) {
              captureException(error, { tags: { area: 'x-agent', op: 'wait-reply' }, extra: { waitId: id } })
              unread = true
            }
          }
          // A settle nobody heard (it went out before the row existed) shows its error in the reply.
          const outcome: WaitOutcome = verdict.outcome === 'completed' && reply?.isApiErrorMessage ? 'error' : verdict.outcome
          await save({ notice: { text: finishNotice(on, callee?.name, outcome, reply?.content, unread), outcome }, firstFailedAt: undefined })
        }
        if (!wait.notice || !(await deliver(wait.notice.text))) return
      } catch (error) {
        await afterFailedSend(wait, error)
        return
      }
      // Sent: the receipt first, so a failed delete is retried as a delete.
      await save({ delivered: true })
      await closeWait(wait)
    })
    // The claim is a try-lock: this look runs again once the holder is likely done, with the verdict it reached.
    if (result && 'outcome' in result) {
      background(async () => {
        await new Promise((resolve) => setTimeout(resolve, CONTENDED_RETRY_MS))
        await deliverWait(id, verdict)
      }, { name: 'session-waits.contended-look' })
    }
  } catch (error) {
    // The row or the waiter could not be read: the sweep looks again.
    captureException(error, { tags: { area: 'x-agent', op: 'wait-notice' }, extra: { waitId: id } })
    await lookAgainSoon()
  }
}

/** Under the claim: what a failed send leaves, by what the delivery says about it. */
async function afterFailedSend(wait: AgentSessionWait, error: unknown): Promise<void> {
  captureException(error, { tags: { area: 'x-agent', op: 'wait-notice' }, extra: { waitId: wait.id } })
  const failure = deliveryFailure(error)
  // The waiter may have the notice: it is not sent twice.
  if (failure?.accepted === 'unknown') {
    await sessionWaits.update(wait.id, { ...wait, delivered: true })
    await closeWait(wait)
    return
  }
  // Refused: not sent again. Unreachable, or not a delivery failure: tried again by the sweep for a wake's retry window.
  if ((failure && failure.code !== 'unavailable') || !(await retryInWindow(wait))) await closeWait(wait)
}

/** Under the claim: a notice that certainly did not go is tried again by the sweep, until a wake's retry window after its first failure. False once past it. */
async function retryInWindow(wait: AgentSessionWait): Promise<boolean> {
  const firstFailedAt = wait.firstFailedAt ?? Date.now()
  if (Date.now() - firstFailedAt > WAKE_RETRY_WINDOW_MS) return false
  if (firstFailedAt !== wait.firstFailedAt) await sessionWaits.update(wait.id, { ...wait, firstFailedAt })
  await lookAgainSoon()
  return true
}

/**
 * A row opening or closing changes what the waiter's session shows: its view refetches, as for a pending wake.
 * Best effort: a failure here must not undo or cut short what changed the row.
 */
async function announceWaits(waiter: SessionRef): Promise<void> {
  try {
    globalFeed.publish({ type: 'session_updated', ...waiter })
    await (await agents.get(waiter.agentSlug))?.sessions.broadcastUpdate(waiter.sessionId)
  } catch (error) {
    captureException(error, { tags: { area: 'x-agent', op: 'announce-wait' } })
  }
}

/** Deletes the row and tells the waiter's session: true for the one call that deleted it. */
async function closeWait(wait: Pick<AgentSessionWait, 'id' | 'waiter'>): Promise<boolean> {
  const closed = await sessionWaits.close(wait.id)
  if (closed) await announceWaits(wait.waiter)
  return closed
}

/** When this process last asked the sweep to run: a later ask never postpones it, as `at` replaces the job. */
let sweepDueAt = 0

/** The sweep looks at every open wait again in a minute, or sooner if it is already due sooner. */
export async function lookAgainSoon(): Promise<void> {
  if (!isBackgroundWorkInitialized() || !taskManager().handles(SESSION_WAITS_SWEEP_TASK)) return
  const at = Date.now() + SWEEP_RETRY_MS
  if (sweepDueAt > Date.now() && sweepDueAt <= at) return
  sweepDueAt = at
  await taskManager().at(at, SESSION_WAITS_SWEEP_TASK, { taskType: SESSION_WAITS_SWEEP_TASK, payload: {} })
}

export async function cancelSweep(): Promise<void> {
  sweepDueAt = 0
  await taskManager().cancel(SESSION_WAITS_SWEEP_TASK)
}

const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029/

/**
 * The host's line names the agent by its name, on one line, with its slug, or
 * by its slug once the agent is gone; the callee's words are quoted line by
 * line, so they never read as the host's.
 */
const NAME_LIMIT = 80

function calleeLabel(on: SessionRef, name: string | undefined): string {
  return name ? `${JSON.stringify(name.replace(/\s+/g, ' ').trim().slice(0, NAME_LIMIT))} (${on.agentSlug}, session ${on.sessionId})` : `${on.agentSlug} (session ${on.sessionId})`
}

export function finishNotice(on: SessionRef, name: string | undefined, outcome: WaitOutcome, lastMessage: string | undefined, unread = false): string {
  // Lost is only what the host knows: no settle heard. The callee may have finished, or its script may run on.
  const header = outcome === 'lost'
    ? `${SYSTEM_MESSAGE_PREFIX}Agent ${calleeLabel(on, name)} went idle without a result the app heard. You will not be notified again: read its transcript to see where it stopped.`
    : `${SYSTEM_MESSAGE_PREFIX}Agent ${calleeLabel(on, name)} finished: ${outcome}.`
  if (unread) return `${header}\nIts last message could not be read.`
  if (lastMessage === undefined) return header
  return `${header}\nIts last message:\n${lastMessage.split(LINE_BREAK).map((line) => `> ${line}`).join('\n')}`
}

function pauseNotice(on: SessionRef, name: string | undefined, causes: PauseCause[], resumesAt: number | undefined): string {
  const reasons = causes.map((cause) => cause !== 'wake'
    ? PAUSE_REASONS[cause]
    : `it scheduled a wake-up${resumesAt ? ` for ${new Date(resumesAt).toISOString()}` : ''}`).join('; ')
  return `${SYSTEM_MESSAGE_PREFIX}Agent ${calleeLabel(on, name)} paused: ${reasons}. You will be notified when it finishes.`
}
