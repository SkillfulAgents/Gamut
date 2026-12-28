/**
 * What the app does with a session's waits whatever they are on: list them,
 * stop them, close them with their session, and look at them again.
 */
import { background } from '@shared/lib/background'
import { isWaitOfKind, onKey, sessionWaits, waiterOf, type SessionRef, type SessionWait, type WaitKind } from '@shared/lib/session-waits'
import type { ApiSessionWait } from '@shared/lib/types/api'
import { lookAtCallee, tellCalleeDeleted } from '../x-agent/wait-notices'
import { kindOf, WAIT_KINDS } from './kinds'
import { closeWait } from './notice-delivery'

export { cancelSweep, lookAgainSoon, SESSION_WAITS_SWEEP_TASK } from './notice-delivery'

/** The waits as their session's views list them, oldest first. */
export function describeWaits(waits: SessionWait[]): ApiSessionWait[] {
  return [...waits]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((wait) => ({ ...kindOf(wait).describe(wait), id: wait.id, kind: wait.on.kind }))
}

/**
 * The person stopped the waiter's waits: they close, and each kind ends what
 * is its own to end (a script stops; a session it invoked runs on). The waiter
 * may itself be a callee paused on these waits, so it is looked at again.
 * With `waitId`, only that wait, and only if the waiter holds it. True when a
 * wait closed.
 */
export async function stopWaitsOf(waiter: SessionRef, waitId?: string): Promise<boolean> {
  let closed = false
  for (const wait of await sessionWaits.heldBy(waiterOf(waiter))) {
    if (waitId && wait.id !== waitId) continue
    if (!(await closeWait(wait))) continue
    closed = true
    kindOf(wait).stopped?.(wait, waitId === undefined)
  }
  if (closed) await lookAtCallee(waiter)
  return closed
}

/** The stop that closed all of the waiter's waits is through: its session can be told what became of them. */
export function afterSessionStopped(waiter: SessionRef): void {
  for (const spec of Object.values(WAIT_KINDS)) spec.sessionStopped?.(waiter)
}

/**
 * A session, or with no session id an agent, was deleted: its own waits go,
 * and whoever waited on it hears `deleted`.
 */
export async function closeWaitsOf(agentSlug: string, sessionId?: string): Promise<void> {
  const waits = sessionId
    ? [
        ...await sessionWaits.heldBy(waiterOf({ agentSlug, sessionId })),
        ...await sessionWaits.waitingOn('agent-session', onKey({ kind: 'agent-session', agentSlug, sessionId })),
      ]
    : await sessionWaits.touching(agentSlug)
  for (const wait of waits) {
    const deletedWaiter = wait.waiter.agentSlug === agentSlug && (!sessionId || wait.waiter.sessionId === sessionId)
    if (deletedWaiter) await closeWait(wait)
    // Sent in the background: a delete never waits on waking the waiter.
    else background(() => tellCalleeDeleted(wait.id), { name: 'session-waits.deleted-notice' })
  }
  for (const spec of Object.values(WAIT_KINDS)) spec.waiterDeleted?.({ agentSlug, sessionId })
}

/** The waiter's session was read: a wait that ended unheard answers now. */
export async function recheckWaits(held: SessionWait[]): Promise<void> {
  await eachKind(held, (spec, waits) => spec.look(waits))
}

/** Every open wait: once after start, and when a notice asked to be tried again. */
export async function sweepWaits(): Promise<void> {
  await eachKind(await sessionWaits.all(), async (spec, waits) => {
    spec.beforeSweep?.(waits)
    await spec.look(waits)
  })
}

/** Runs `look` for every kind with its waits. One kind failing does not keep the others from being looked at. */
async function eachKind(waits: SessionWait[], look: <K extends WaitKind>(spec: (typeof WAIT_KINDS)[K], waits: SessionWait<K>[]) => Promise<void>): Promise<void> {
  const failures: unknown[] = []
  for (const kind of Object.keys(WAIT_KINDS) as WaitKind[]) {
    const ofKind = waits.filter((wait) => isWaitOfKind(wait, kind))
    try {
      await look(WAIT_KINDS[kind] as never, ofKind as never)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
}

