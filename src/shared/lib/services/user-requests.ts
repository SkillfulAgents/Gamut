import { randomUUID } from 'crypto'
import { agents, type AgentReference } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import type { UserAnswer, UserRequestRow, UserRequestsClosed } from '@shared/lib/agent-actor/host-port'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { withClaim } from '@shared/lib/scheduler/wake-delivery'
import { WAITING_VALUE, closedNotice } from '@shared/lib/tools/requests/answer-notice'
import type { UserInputRequestTransition } from '@shared/lib/tools/requests/agent-input-requests'
import {
  isDetachedRequest,
  isReplayableUserInputRequest,
  pendingUserInputRequestSchema,
  type PendingUserInputRequest,
  type PendingUserInputRequestInput,
} from '@shared/lib/tools/requests/request-schema'
import { sessionWaits } from '@shared/lib/session-waits'
import { userRequestWaits, type UserRequestWait } from '@shared/lib/session-waits/user-request-waits'
import { afterContention, deliverNotice, lookAgainSoon, retryInWindow } from './x-agent/wait-notices'

/**
 * Opens the row of a request a person answers later. The row is the request: its card shows from
 * it. A row already open is kept, with any answer on it. Null when no row could be saved: the card
 * then blocks, as for a kind that does not detach.
 */
export async function openUserRequest(agentSlug: string, opened: PendingUserInputRequestInput): Promise<'open' | 'answered' | null> {
  const parsed = pendingUserInputRequestSchema.safeParse(opened)
  if (!parsed.success || !parsed.data.scope.sessionId) return null
  let row: UserRequestWait | null
  try {
    row = await userRequestWaits.open({ waiter: { type: 'session', agentSlug, sessionId: parsed.data.scope.sessionId }, request: parsed.data })
  } catch (error) {
    captureException(error, { tags: { area: 'user-requests', op: 'open' }, extra: { requestId: parsed.data.id } })
    return null
  }
  if (!row) return null
  if (row.notice) return 'answered'
  await announce(agentSlug, { type: 'created', request: row.request })
  return 'open'
}

/**
 * Tells the agent a row opened or closed: its card shows or goes, the session's dot is read again
 * from the rows, and a created one's call is freed. Lost, every read still reads the rows, and the
 * sweep frees the call.
 */
async function announce(agentSlug: string, transition: UserInputRequestTransition): Promise<void> {
  try {
    await (await agents.get(agentSlug))?.inputs.announce(transition)
  } catch (error) {
    captureException(error, { tags: { area: 'user-requests', op: 'announce' }, extra: { requestId: transition.request.id } })
    // The sweep repairs a row nobody heard open. A closed row's dot is read again on the session's next frame.
    if (transition.type === 'created') lookAgainLater()
  }
}

/** The agent's request rows, the session's, or one request's, with the answer each holds. */
export async function userRequestRows(agentSlug: string, { sessionId, requestId }: { sessionId?: string; requestId?: string }): Promise<UserRequestRow[]> {
  const rows = requestId ? [await userRequestWaits.get(agentSlug, requestId)] : await userRequestWaits.heldBy(agentSlug, sessionId)
  return rows.flatMap((row) => !row || (sessionId && row.waiter.sessionId !== sessionId) ? [] : [{ request: row.request, ...(row.notice && { answer: row.notice.outcome }) }])
}

/** A request registered detached, its row saved: its parked call returns now. A blocking one is left parked. */
export async function freeOpenedCall(agentSlug: string, opened: unknown): Promise<void> {
  const parsed = pendingUserInputRequestSchema.safeParse(opened)
  if (!parsed.success || !isDetachedRequest(parsed.data)) return
  let actor: AgentReference | null
  try {
    actor = await agents.get(agentSlug)
  } catch (error) {
    captureException(error, { tags: { area: 'user-requests', op: 'free' }, extra: { requestId: parsed.data.id } })
    return lookAgainLater()
  }
  if (actor) await freeCall(actor, parsed.data, 'opened')
}

/**
 * Frees the request's parked call with the waiting note, through the session's attached stream,
 * so the agent's next request is seen (as a wait's look attaches before it observes). Repeated,
 * never recorded: a free that finds nothing parked only buffers a note for that call. A machine
 * known stopped has no call parked, and the sweep leaves one not known to run to the next start
 * or send. False when the free failed: after an open it asks the sweep to try again, the sweep
 * asks again while the row is in the retry window, and a send retries in its own window.
 */
async function freeCall(actor: AgentReference, request: PendingUserInputRequest, by: 'opened' | 'send' | 'sweep'): Promise<boolean> {
  try {
    // The cached status reads stopped when unknown.
    if ((await actor.container.status()).status !== 'running' && (by === 'sweep' || (await actor.container.isDefinitelyStopped()))) return true
    const { sessionId } = request.scope
    if (sessionId && !(await actor.sessions.live(sessionId)).streamAttached) await actor.sessions.attach(sessionId)
    const response = await actor.container.fetch(`/inputs/${encodeURIComponent(request.id)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: WAITING_VALUE }),
    })
    if (response.ok) return true
    console.error(`[UserRequests] The container would not free ${request.id}: ${response.status}`)
  } catch (error) {
    console.error(`[UserRequests] Could not free ${request.id}:`, error)
  }
  if (by === 'opened') lookAgainLater()
  return false
}

function lookAgainLater(): void {
  background(lookAgainSoon(), { name: 'user-requests.look-again' })
}

/**
 * Keeps a person's answer on its row, composed once, then sends it. The first decision alone keeps
 * one: the notice is set only where the row holds none. Its card goes now; the session holds until
 * the answer is sent.
 */
export async function deliverUserAnswer({ agentSlug, requestId, outcome, notice }: UserAnswer): Promise<'answered' | 'not-open'> {
  const row = await userRequestWaits.get(agentSlug, requestId)
  if (!row || row.notice || !(await sessionWaits.setNotice(row.id, { ...row, notice: { text: notice, uuid: randomUUID(), outcome } }))) return 'not-open'
  await announce(agentSlug, { type: 'resolved', request: row.request, outcome })
  // Not waited for: the person's click does not wait on an asleep machine's start.
  background(sendAnswer(agentSlug, requestId), { name: 'user-requests.send-answer' })
  return 'answered'
}

/**
 * Sends a kept answer once, under the request's claim, as a wait's notice is sent: the call is
 * freed first, so the answer never queues behind it. A Stop's notice goes into the transcript
 * only, starting no turn, and waits on its row while the machine is not running. Refused: the row
 * closes. Otherwise, a failed free included, it is retried, and kept past the window: an answer
 * is never dropped.
 */
async function sendAnswer(agentSlug: string, requestId: string): Promise<void> {
  try {
    const result = await withClaim(agentSlug, `user-request:${requestId}`, async (actor) => {
      const row = await userRequestWaits.get(agentSlug, requestId)
      if (!row?.notice) return
      const { sessionId } = row.waiter
      const retry = async () => {
        await retryInWindow(row, (firstFailedAt) => sessionWaits.update(row.id, { ...row, firstFailedAt }))
      }
      try {
        // A send that may have landed (an unclear failure, a crash before the row went) is not sent twice.
        if (await actor.messages.findLastEntry(sessionId, { kind: 'user', uuid: row.notice.uuid })) {
          await sessionWaits.close(row.id)
          return
        }
        if (row.notice.outcome === 'closed') {
          if ((await actor.container.status()).status !== 'running') return
          await deliverNotice(actor, sessionId, row.notice.text, { type: 'human' }, row.notice.uuid, { transcriptOnly: true })
        } else {
          await actor.container.start()
          if (!(await freeCall(actor, row.request, 'send'))) return retry()
          // A session or agent deleted meanwhile took the row: nothing is sent.
          if (!(await userRequestWaits.get(agentSlug, requestId))) return
          await deliverNotice(actor, sessionId, row.notice.text, { type: 'human' }, row.notice.uuid)
        }
      } catch (error) {
        captureException(error, { tags: { area: 'user-requests', op: 'send-answer' }, extra: { requestId } })
        const failure = deliveryFailure(error)
        // Only a refusal closes the row: a deleted session closes its own rows, and a session the container lost may come back.
        if (failure?.code === 'rejected') await sessionWaits.close(row.id)
        else await retry()
        return
      }
      await sessionWaits.close(row.id)
    })
    // The holder may have read the row before this answer was saved.
    if (result && 'outcome' in result) afterContention(() => sendAnswer(agentSlug, requestId), 'user-requests.contended-send')
  } catch (error) {
    // The row or the session could not be read: the answer stays kept, and the sweep looks again.
    captureException(error, { tags: { area: 'user-requests', op: 'send-answer' }, extra: { requestId } })
    lookAgainLater()
  }
}

/** The session's Stop notices kept on their rows go now, before a turn starts. */
export async function sendClosedNotices(agentSlug: string, sessionId: string): Promise<void> {
  for (const row of await userRequestWaits.heldBy(agentSlug, sessionId)) {
    if (row.notice?.outcome === 'closed') await sendAnswer(agentSlug, row.request.id)
  }
}

/**
 * Send again the answers kept on rows: the session's (a read, a message), or every one (the
 * sweep, which also frees the calls of open rows). The sweep sends an answer only inside the
 * retry window from its first failure; a read or a message sends an older one too.
 */
export async function retryUserAnswers(agentSlug?: string, sessionId?: string): Promise<void> {
  const rows = agentSlug ? await userRequestWaits.heldBy(agentSlug, sessionId) : await userRequestWaits.all()
  for (const row of rows) {
    if (row.notice) {
      if (agentSlug || row.firstFailedAt === undefined || Date.now() - row.firstFailedAt <= WAKE_RETRY_WINDOW_MS) await sendAnswer(row.waiter.agentSlug, row.request.id)
    } else if (!agentSlug) await freeOpenRow(row)
  }
}

/**
 * A session read's rows: an answer whose send failed tries again, as does a Stop's notice kept while
 * the machine was not running. An answer not tried yet is its first send's.
 */
export async function retryFailedAnswers(rows: UserRequestWait[]): Promise<void> {
  for (const row of rows) {
    if (row.notice && (row.firstFailedAt !== undefined || row.notice.outcome === 'closed')) await sendAnswer(row.waiter.agentSlug, row.request.id)
  }
}

/**
 * The sweep frees an open row's call. A row beside a blocking card of the same call (an open that
 * failed partway) closes, and that card's call is never freed.
 */
async function freeOpenRow(row: UserRequestWait): Promise<void> {
  try {
    const actor = await agents.get(row.waiter.agentSlug)
    if (!actor) return
    const card = await actor.inputs.get(row.request.id)
    if (card && !isDetachedRequest(card) && isReplayableUserInputRequest(card)) {
      await sessionWaits.closeIfUnanswered(row.id)
      return
    }
    // A free that failed on a running machine asks again while the row is young; one not known to run waits for a start or send.
    if (!(await freeCall(actor, row.request, 'sweep')) && Date.now() - row.createdAt.getTime() <= WAKE_RETRY_WINDOW_MS) lookAgainLater()
  } catch (error) {
    captureException(error, { tags: { area: 'user-requests', op: 'free' }, extra: { requestId: row.request.id } })
    lookAgainLater()
  }
}

/**
 * Closes the session's requests to a person, or with no session the agent's (`UserRequestsClosed`).
 * A Stop, or a message in the session's chat, leaves an answered one to be sent, and keeps on each
 * it closes a notice telling the agent.
 */
export async function closeUserRequestsOf(agentSlug: string, sessionId: string | undefined, closed: UserRequestsClosed): Promise<void> {
  for (const row of await userRequestWaits.heldBy(agentSlug, sessionId)) {
    const id = row.request.id
    if ('all' in closed || 'dropped' in closed) {
      // A dropped call's row goes only while unanswered: an answer saved since this read is kept.
      const gone = 'all' in closed ? sessionWaits.close(row.id) : closed.dropped.includes(id) && !row.notice && sessionWaits.closeIfUnanswered(row.id)
      if (await gone && !row.notice) await announce(agentSlug, { type: 'resolved', request: row.request, outcome: 'cancelled' })
      continue
    }
    if (row.notice) continue
    const replied = 'repliedInChat' in closed
    if (replied ? row.request.kind !== 'question' : !closed.requestIds.includes(id) && !(closed.openedBefore !== undefined && row.createdAt.getTime() < closed.openedBefore)) continue
    if (!(await sessionWaits.setNotice(row.id, { ...row, notice: { text: closedNotice(row.request, replied), uuid: randomUUID(), outcome: 'closed' } }))) continue
    await announce(agentSlug, { type: 'resolved', request: row.request, outcome: replied ? 'superseded' : 'cancelled' })
    // Not waited for: the Stop, or the message, that closed it is still on its way.
    background(sendAnswer(agentSlug, id), { name: 'user-requests.send-closed' })
  }
}
