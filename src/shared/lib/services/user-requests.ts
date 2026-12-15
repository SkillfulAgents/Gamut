import { randomUUID } from 'crypto'
import { agents, type AgentReference } from '@shared/lib/agent-actor'
import { deliveryFailure } from '@shared/lib/agent-actor/delivery-errors'
import type { UserAnswer, UserRequestsClosed } from '@shared/lib/agent-actor/host-port'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { withClaim } from '@shared/lib/scheduler/wake-delivery'
import { asked, waitingValue } from '@shared/lib/tools/requests/answer-notice'
import type { StoppedRequest } from '@shared/lib/types/agent'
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
 * Opens the row of a request a person answers later, before its card registers: no decision can
 * reach a card without a row. A row already open is kept, with any answer on it. Null when no row
 * could be saved: the card then blocks, as for a kind that does not detach.
 */
export async function openUserRequest(agentSlug: string, opened: PendingUserInputRequestInput): Promise<'open' | 'answered' | null> {
  const parsed = pendingUserInputRequestSchema.safeParse(opened)
  if (!parsed.success || !parsed.data.scope.sessionId) return null
  try {
    const row = await userRequestWaits.open({ waiter: { type: 'session', agentSlug, sessionId: parsed.data.scope.sessionId }, request: parsed.data })
    return row?.notice ? 'answered' : 'open'
  } catch (error) {
    captureException(error, { tags: { area: 'user-requests', op: 'open' }, extra: { requestId: parsed.data.id } })
    return null
  }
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
      body: JSON.stringify({ value: waitingValue(request) }),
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

/** Its call failed: an unanswered row closes. An answered one stays, and its answer is still sent. */
export async function closeRequestRow(agentSlug: string, requestId: string): Promise<void> {
  const row = await userRequestWaits.get(agentSlug, requestId)
  if (row && !row.notice) await sessionWaits.close(row.id)
}

/**
 * Keeps a person's answer on its row, composed once, then sends it. The caller holds the request's
 * claim in the agent's store, and closes its card once this answers 'answered'.
 */
export async function deliverUserAnswer({ agentSlug, requestId, outcome, notice }: UserAnswer): Promise<'answered' | 'not-open'> {
  const row = await userRequestWaits.get(agentSlug, requestId)
  if (!row) return 'not-open'
  if (!row.notice && !(await sessionWaits.update(row.id, { ...row, notice: { text: notice, uuid: randomUUID(), outcome } }))) return 'not-open'
  // Not waited for: the person's click does not wait on an asleep machine's start.
  background(sendAnswer(agentSlug, requestId), { name: 'user-requests.send-answer' })
  return 'answered'
}

/**
 * Sends a kept answer once, under the request's claim, as a wait's notice is sent: the call is
 * freed first, so the answer never queues behind it. Refused: the row closes. Otherwise, a failed
 * free included, it is retried, and kept past the window: an answer is never dropped.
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
          await closeRow(actor, row)
          return
        }
        await actor.container.start()
        if (!(await freeCall(actor, row.request, 'send'))) return retry()
        // Stop deletes the row outside this claim: a request it closed meanwhile sends nothing.
        if (!(await userRequestWaits.get(agentSlug, requestId))) return
        await deliverNotice(actor, sessionId, row.notice.text, { type: 'human' }, row.notice.uuid)
      } catch (error) {
        captureException(error, { tags: { area: 'user-requests', op: 'send-answer' }, extra: { requestId } })
        const failure = deliveryFailure(error)
        // Only a refusal closes the row: a deleted session closes its own rows, and a session the container lost may come back.
        if (failure?.code === 'rejected') await closeRow(actor, row)
        else await retry()
        return
      }
      await closeRow(actor, row)
    })
    // The holder may have read the row before this answer was saved.
    if (result && 'outcome' in result) afterContention(() => sendAnswer(agentSlug, requestId), 'user-requests.contended-send')
  } catch (error) {
    // The row or the session could not be read: the answer stays kept, and the sweep looks again.
    captureException(error, { tags: { area: 'user-requests', op: 'send-answer' }, extra: { requestId } })
    lookAgainLater()
  }
}

/** True when this call closed the row. */
async function closeRow(actor: AgentReference | null, row: UserRequestWait): Promise<boolean> {
  if (!(await sessionWaits.close(row.id))) return false
  await actor?.inputs.closeDetached(row.request.id, 'cancelled')
  return true
}

/**
 * Send again the answers kept on rows: the session's (a read, a message), or every one (the
 * sweep, which first loads what a load could not, and frees the calls of open rows). The sweep
 * sends an answer only inside the retry window from its first failure; a read or a message
 * sends an older one too.
 */
export async function retryUserAnswers(agentSlug?: string, sessionId?: string): Promise<void> {
  if (!agentSlug && !loaded) await loadUserRequests()
  const rows = agentSlug ? await userRequestWaits.heldBy(agentSlug, sessionId) : await userRequestWaits.all()
  for (const row of rows) {
    if (row.notice) {
      if (agentSlug || row.firstFailedAt === undefined || Date.now() - row.firstFailedAt <= WAKE_RETRY_WINDOW_MS) await sendAnswer(row.waiter.agentSlug, row.request.id)
    } else if (!agentSlug) await freeOpenRow(row)
  }
}

/** A session read's rows: an answer whose send failed tries again. One not tried yet is its first send's. */
export async function retryFailedAnswers(rows: UserRequestWait[]): Promise<void> {
  for (const row of rows) {
    if (row.notice && row.firstFailedAt !== undefined) await sendAnswer(row.waiter.agentSlug, row.request.id)
  }
}

/**
 * The sweep frees an open row's call, registering it first when its store has no entry and no
 * open is in flight, as a load does. A row beside a blocking card (an open that failed partway),
 * or beside a card already settled, closes, and that card's call is never freed. A row Stop
 * closed while it registered drops its card.
 */
async function freeOpenRow(row: UserRequestWait): Promise<void> {
  try {
    const actor = await agents.get(row.waiter.agentSlug)
    if (!actor) return
    const id = row.request.id
    let entry = await actor.inputs.get(id)
    if (entry && !isDetachedRequest(entry) && isReplayableUserInputRequest(entry)) {
      await sessionWaits.close(row.id)
      return
    }
    if (!entry && (await actor.inputs.recentResolution(id))) {
      // An answer is saved on its row before its card settles: read after the settle, a row with none has none coming.
      if (!(await userRequestWaits.get(row.waiter.agentSlug, id))?.notice) await sessionWaits.close(row.id)
      return
    }
    if (!entry || !isDetachedRequest(entry)) {
      await actor.inputs.syncDetached([{ request: row.request, answered: false }])
      entry = await actor.inputs.get(id)
      if (entry && !(await userRequestWaits.get(row.waiter.agentSlug, id))) {
        await actor.inputs.closeDetached(id, 'cancelled')
        return
      }
    }
    // A free that failed on a running machine asks again while the row is young; one not known to run waits for a start or send.
    if (entry && isDetachedRequest(entry) && !(await freeCall(actor, entry, 'sweep')) && Date.now() - row.createdAt.getTime() <= WAKE_RETRY_WINDOW_MS) lookAgainLater()
  } catch (error) {
    captureException(error, { tags: { area: 'user-requests', op: 'free' }, extra: { requestId: row.request.id } })
    lookAgainLater()
  }
}

/** The person stopped the session, or it or its agent was deleted: its requests close, with no message. Answers the ones this closed. */
export async function closeUserRequestsOf(agentSlug: string, sessionId: string | undefined, closed: UserRequestsClosed): Promise<StoppedRequest[]> {
  const actor = await agents.get(agentSlug)
  const closedNow: StoppedRequest[] = []
  for (const row of await userRequestWaits.heldBy(agentSlug, sessionId)) {
    const closes = 'all' in closed || closed.requestIds.includes(row.request.id) || (closed.openedBefore !== undefined && row.createdAt.getTime() < closed.openedBefore)
    if (closes && (await closeRow(actor, row))) closedNow.push({ id: row.request.id, label: asked(row.request) })
  }
  return closedNow
}

/** False once a start's load failed: the sweep loads every agent's rows again. */
let loaded = true

/** Every agent's request rows go back into its store at a start. One agent's failure leaves the rest loaded. */
export async function loadUserRequests(): Promise<void> {
  let rows: UserRequestWait[]
  try {
    rows = await userRequestWaits.all()
  } catch (error) {
    return loadFailed(error)
  }
  loaded = true
  for (const slug of new Set(rows.map((row) => row.waiter.agentSlug))) {
    const held = rows.filter((row) => row.waiter.agentSlug === slug)
    try {
      const actor = await agents.get(slug)
      if (actor) await syncRows(actor, held)
      // Its agent is gone: nobody is left to answer.
      else for (const row of held) await sessionWaits.close(row.id)
    } catch (error) {
      loadFailed(error, slug)
    }
  }
}

/** One agent's rows back into its new, empty store (a Cloudflare object replaced), through the actor handed in. A failure throws: the object loads again on its next call. */
export async function loadAgentRequests(agentSlug: string, actor: Pick<AgentReference, 'inputs' | 'sessions'>): Promise<void> {
  await syncRows(actor, await userRequestWaits.heldBy(agentSlug))
}

/** Every row goes back in, answered or not. Only a row whose session is gone closes, as a wait's does. */
async function syncRows(actor: Pick<AgentReference, 'inputs' | 'sessions'>, rows: UserRequestWait[]): Promise<void> {
  const owned: UserRequestWait[] = []
  for (const row of rows) {
    if (await actor.sessions.metadata(row.waiter.sessionId)) owned.push(row)
    else await sessionWaits.close(row.id)
  }
  await actor.inputs.syncDetached(owned.map((row) => ({ request: row.request, answered: !!row.notice })))
  // The sweep frees each open row's call and sends each answer. Not waited for: an agent's first call waits for this load.
  if (owned.length > 0) lookAgainLater()
}

function loadFailed(error: unknown, agentSlug?: string): void {
  captureException(error, { tags: { area: 'user-requests', op: 'load' }, extra: { agentSlug } })
  loaded = false
  lookAgainLater()
}
