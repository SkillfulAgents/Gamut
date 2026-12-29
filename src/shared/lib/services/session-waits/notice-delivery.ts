/**
 * What every kind of wait shares: telling the waiter once its wait is over,
 * exactly once and through failures, and closing the row. What a wait is on,
 * and when that is over, is its kind's (`kinds.ts`).
 */
import { randomUUID } from 'crypto'
import { agents, type AgentReference } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import { isBackgroundWorkInitialized, taskManager } from '@shared/lib/background-work'
import { automatedSender } from '@shared/lib/container/types'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { withClaim } from '@shared/lib/scheduler/wake-delivery'
import { sessionWaits, waitedOnSession, type SessionWait, type SessionWaitData, type WaitNotice } from '@shared/lib/session-waits'

/** The task that looks at every open wait: once after start, and again after a notice that could not go. */
export const SESSION_WAITS_SWEEP_TASK = 'agent.session-waits-sweep'
const SWEEP_RETRY_MS = 60_000

/**
 * Runs `fn` with the wait's row, read again under its claim: whoever holds the
 * claim is the one who tells the waiter and writes the row. A row whose
 * notice went, or whose waiter is gone, is closed instead, and one that is
 * gone runs nothing. False when another holds the claim.
 */
export async function underWaitClaim(wait: SessionWait, fn: (actor: AgentReference, wait: SessionWait) => Promise<void>): Promise<boolean> {
  // The waiter's agent is gone: nothing holds its claim, and nobody is left to tell.
  if (!(await agents.get(wait.waiter.agentSlug))) {
    await closeWait(wait)
    return true
  }
  const result = await withClaim(wait.waiter.agentSlug, `wait:${wait.id}`, async (actor) => {
    const row = await sessionWaits.get(wait.id)
    if (!row) return
    // Its notice went, or may have, and only the delete failed: delete, never send again.
    if (row.delivered || !(await actor.sessions.metadata(row.waiter.sessionId))) {
      await closeWait(row)
      return
    }
    await fn(actor, row)
  })
  return !(result && 'outcome' in result)
}

/**
 * Under the claim: a host notice, which starts the waiter's turn as a wake
 * does, or joins the one it is in without settling the asks it has open. Stop
 * deletes the row outside the claim: a wait it closed while the notice was
 * composed sends nothing. False when it did not go.
 */
export async function sendToWaiter(actor: AgentReference, wait: SessionWait, content: string): Promise<boolean> {
  if (!(await sessionWaits.get(wait.id))) return false
  await actor.messages.deliver({
    sessionId: wait.waiter.sessionId,
    content,
    uuid: randomUUID(),
    options: { shouldQuery: true },
    cancelAwaiting: false,
    keepOpenRequests: true,
    context: { sender: automatedSender(wait.id) },
  })
  return true
}

/**
 * Under the claim: tells the waiter its wait is over. The notice is composed
 * once and stored, and every try sends that stored notice. Delivered: a
 * receipt, then the row goes, so a failed delete is retried as a delete. A
 * failure is classed by what the delivery says (`deliveryFailure`):
 * unreachable is tried again by the sweep for a wake's retry window, counted
 * from the first failed send; refused or possibly delivered is not sent again.
 * True once the wait is over.
 */
export async function sendFinishNotice(actor: AgentReference, wait: SessionWait, compose?: () => Promise<WaitNotice>): Promise<boolean> {
  let row = wait
  const save = async (changes: Partial<SessionWaitData>) => {
    row = { ...row, ...changes }
    await sessionWaits.update(row.id, row)
  }
  try {
    if (!row.notice && compose) await save({ notice: await compose(), firstFailedAt: undefined })
    if (!row.notice || !(await sendToWaiter(actor, row, row.notice.text))) return false
  } catch (error) {
    return afterFailedSend(row, error)
  }
  // Sent: the receipt first, so a failed delete is retried as a delete.
  await save({ delivered: true })
  await closeWait(row)
  return true
}

/** Under the claim: what a failed send leaves, by what the delivery says about it. True when the wait is over all the same. */
export async function afterFailedSend(wait: SessionWait, error: unknown): Promise<boolean> {
  captureException(error, { tags: { area: 'session-waits', op: 'wait-notice' }, extra: { waitId: wait.id, kind: wait.on.kind } })
  const failure = deliveryFailure(error)
  // The waiter may have the notice: it is not sent twice.
  if (failure?.accepted === 'unknown') {
    await sessionWaits.update(wait.id, { ...wait, delivered: true })
    await closeWait(wait)
    return true
  }
  // Refused: not sent again. Unreachable, or not a delivery failure: tried again by the sweep for a wake's retry window.
  if ((failure && failure.code !== 'unavailable') || !(await retryInWindow(wait))) {
    await closeWait(wait)
    return true
  }
  return false
}

/** Under the claim: a notice that certainly did not go is tried again by the sweep, until a wake's retry window after its first failure. False once past it. */
export async function retryInWindow(wait: SessionWait): Promise<boolean> {
  const firstFailedAt = wait.firstFailedAt ?? Date.now()
  if (Date.now() - firstFailedAt > WAKE_RETRY_WINDOW_MS) return false
  if (firstFailedAt !== wait.firstFailedAt) await sessionWaits.update(wait.id, { ...wait, firstFailedAt })
  await lookAgainSoon()
  return true
}

/**
 * A row opening or closing changes what its sessions show: the waiter's (what
 * it waits on, refetched as for a pending wake), and the one it waits on, if
 * it is on one, whose header shows the waiting agent as here. Best effort: a
 * failure here must not undo or cut short what changed the row.
 */
export async function announceWait({ waiter, on }: Pick<SessionWaitData, 'waiter' | 'on'>): Promise<void> {
  try {
    globalFeed.publish({ type: 'session_updated', agentSlug: waiter.agentSlug, sessionId: waiter.sessionId })
    // On the waited-on agent's channel: only people who can open it hear of it.
    const session = waitedOnSession(on)
    if (session) globalFeed.publish({ type: 'session_updated', ...session })
    await (await agents.get(waiter.agentSlug))?.sessions.broadcastUpdate(waiter.sessionId)
  } catch (error) {
    captureException(error, { tags: { area: 'session-waits', op: 'announce-wait' } })
  }
}

/** Deletes the row and tells its sessions: true for the one call that deleted it. */
export async function closeWait(wait: Pick<SessionWait, 'id' | 'waiter' | 'on'>): Promise<boolean> {
  const closed = await sessionWaits.close(wait.id)
  if (closed) await announceWait(wait)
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
