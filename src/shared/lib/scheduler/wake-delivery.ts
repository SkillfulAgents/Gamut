/**
 * Session wake delivery — the single path that resumes a sleeping session,
 * shared by the scheduler's wake branch and the manual "Run now" route.
 *
 * The claim serializes scheduled and manual sends. The lastWake receipt
 * reconciles a send that landed before a restart left its row open.
 */

import { agents, type AgentReference } from '@shared/lib/agent-actor'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import { closeWake } from '@shared/lib/services/scheduled-task-service'
import { sessionWaits, type SessionWait } from '@shared/lib/session-waits'
import { agentExists } from '@shared/lib/services/agent-service'
import { buildWakeMessage } from './wake-message'
import { randomUUID } from 'crypto'

export type WakeDeliveryResult =
  | { outcome: 'delivered'; sessionId: string }
  // Already delivered for this exact slot (lastWake matches); row closed
  | { outcome: 'reconciled'; sessionId: string }
  // Another caller holds the claim right now — nothing sent, nothing changed
  | { outcome: 'in-flight' }
  // Fresh read shows the row was closed or replaced
  | { outcome: 'not-pending' }
  | { outcome: 'session-missing' }
  | { outcome: 'agent-missing' }

/**
 * Run `fn` under the claim `key`, a lock the agent holds: one caller at a
 * time, and none while another holds it. Shared by session wakes and the
 * notices of session waits.
 */
export async function withClaim<T>(agentSlug: string, key: string, fn: (actor: AgentReference) => Promise<T>): Promise<T | { outcome: 'in-flight' }> {
  const actor = await agents.require(agentSlug)
  const claim = await actor.locks.tryAcquire(key)
  if (!claim) return { outcome: 'in-flight' }
  try {
    return await fn(actor)
  } finally {
    await actor.locks.release(key, claim)
  }
}

/**
 * Deliver a session wake. Throws on transient delivery failure (container
 * unreachable, send error) with the task left pending — callers decide the
 * retry policy. A wake the container certainly did not take, or whose session
 * it is not running, leaves the session idle; one it may be running keeps the
 * session busy until its stream settles it.
 */
export async function deliverSessionWake(
  staleTask: SessionWait<'wake'>,
  trigger: 'scheduled' | 'manual'
): Promise<WakeDeliveryResult> {
  const { agentSlug, sessionId } = staleTask.waiter
  if (!(await agentExists(agentSlug))) {
    await closeWake(staleTask)
    return { outcome: 'agent-missing' }
  }

  return withClaim<WakeDeliveryResult>(agentSlug, `wake:${staleTask.id}`, async (actor) => {
    // A concurrent delivery or replacement may have removed this exact row.
    const task = await sessionWaits.get(staleTask.id, 'wake')
    if (!task) return { outcome: 'not-pending' }

    // Session-exists guard: the wake outlives most session lifecycles, so the
    // target may have been deleted while sleeping.
    const sessionMeta = await actor.sessions.metadata(sessionId)
    if (!sessionMeta) {
      await closeWake(task)
      return { outcome: 'session-missing' }
    }

    // Duplicate-fire guard (mirrors getSessionForScheduledExecution on the
    // create path): if this exact wake slot was already delivered, the send
    // succeeded but recording the execution didn't — just reconcile.
    const executionAt = new Date(task.wakeAt).toISOString()
    if (
      sessionMeta.lastWake?.taskId === task.id &&
      sessionMeta.lastWake.executionAt === executionAt
    ) {
      await closeWake(task)
      return { outcome: 'reconciled', sessionId }
    }

    // Cold start is fine: the delivery starts the container, and a session
    // with no live process resumes from the container's session descriptor.
    // If the session went to sleep with a blocking user-input request still
    // open (agent asked, nobody answered), it is cancelled so the wake
    // message starts a fresh turn instead of deadlocking behind the blocked tool.
    await actor.messages.deliver({
      sessionId,
      content: buildWakeMessage(task, trigger),
      uuid: randomUUID(),
      options: { shouldQuery: true },
      cancelAwaiting: true,
    })

    // Side effect landed; record the slot so a crash between here and
    // closeWake can't double-deliver on the next attempt.
    await actor.sessions.updateMetadata(sessionId, {
      lastWake: { taskId: task.id, executionAt },
    })
    await closeWake(task)

    if (trigger === 'scheduled') notificationManager.signalAutomationRun('session_scheduled', sessionId, agentSlug)

    globalFeed.publish({ type: 'scheduled_task_ran', taskId: task.id, agentSlug })

    return { outcome: 'delivered', sessionId }
  })
}
