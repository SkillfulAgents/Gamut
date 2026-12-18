/**
 * Threads: side conversations about one message of a session.
 *
 * A thread is nothing but a child session, a bounded fork of its parent whose
 * metadata carries `thread`. This file only creates one and lists a parent's;
 * every reply, read, rename and delete is the ordinary session route on the
 * child's id. Nothing else stores thread state.
 */
import { randomUUID } from 'node:crypto'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { ContainerNotFoundError } from '@shared/lib/container/types'
import { captureException } from '@shared/lib/error-reporting'
import { sortSessionsByActivity } from '@shared/lib/session-ordering'
import type { SessionMetadata } from '@shared/lib/types/agent'
import type { ApiCreatedSessionThread, ApiSessionThread } from '@shared/lib/types/api'
import { getSessionIdsWithUnreadNotifications } from './notification-service'
import { runtimeChoices } from './session-fork-service'
import { getSessionIdsMarkedUnread } from './session-unread-service'

/** Why a thread request was refused, as the route answers it. */
export interface ThreadRefusal {
  status: 404 | 409
  error: string
}

const PARENT_NOT_FOUND: ThreadRefusal = { status: 404, error: 'Session not found' }

/** The parent's metadata, or undefined when the id is not a session a thread can hang from. */
async function threadParentMetadata(actor: AgentOperations, sessionId: string): Promise<SessionMetadata | null | undefined> {
  const parent = await actor.sessions.getWithMetadata(sessionId)
  // A thread has no threads of its own: nesting is not offered.
  if (!parent || parent.metadata?.thread) return undefined
  return parent.metadata
}

/**
 * Take back a thread whose copy was not made: its registration, and whatever
 * the container wrote or holds for it (a fork whose answer was lost may have
 * landed). A registration this cannot remove is pruned like any whose
 * transcript never came.
 */
async function discardThread(actor: AgentOperations, id: string): Promise<void> {
  try {
    await actor.sessions.delete(id)
  } catch (error) {
    console.error(`thread: host delete of ${id} failed`, error)
    captureException(error, { tags: { area: 'threads', op: 'discard' }, extra: { agentSlug: actor.slug, sessionId: id } })
  } finally {
    await actor.sessions.deleteLive(id).catch(console.error)
  }
}

/**
 * Open a thread on one message of `parentSessionId`: fork the parent through
 * the end of that message's turn into a new session, and register it as the
 * parent's thread. The first reply is then an ordinary send to the new id.
 */
export async function createSessionThread(
  actor: AgentOperations,
  parentSessionId: string,
  anchorMessageUuid: string,
  createdBy: { userId?: string; deviceId?: string } = {},
): Promise<ApiCreatedSessionThread | ThreadRefusal> {
  const parentMetadata = await threadParentMetadata(actor, parentSessionId)
  if (parentMetadata === undefined) return PARENT_NOT_FOUND

  const boundary = await actor.messages.threadForkBoundary(parentSessionId, anchorMessageUuid)
  if (boundary.kind === 'anchor-missing') return { status: 404, error: 'Message not found' }
  if (boundary.kind === 'not-ready') {
    return { status: 409, error: 'Wait for the agent to finish its answer before starting a thread here' }
  }
  // Only now: a request that is refused above does not wake the agent.
  await actor.container.start()

  // The id is chosen here so the thread is registered before its transcript
  // exists. Copied first, the transcript would be an unregistered file for a
  // moment, and every listing would show it as an ordinary session.
  const id = randomUUID()
  const name = boundary.anchorText || 'Thread'
  await actor.sessions.register(id, name, {
    thread: { parentSessionId, anchorMessageUuid },
    ...runtimeChoices(parentMetadata),
    ...(createdBy.userId ? { createdByUserId: createdBy.userId } : {}),
    ...(createdBy.deviceId ? { createdByDeviceId: createdBy.deviceId } : {}),
  })

  let forked: { id: string } | null
  try {
    forked = await actor.sessions.fork(parentSessionId, { targetId: id, upToMessageId: boundary.upToMessageId })
  } catch (error) {
    await discardThread(actor, id)
    if (error instanceof ContainerNotFoundError) return PARENT_NOT_FOUND
    throw error
  }
  if (!forked) {
    // An agent image from before the bounded fork: never fall back to a full
    // copy, which would hand the thread everything said after the message.
    await discardThread(actor, id)
    return { status: 409, error: 'Restart the agent to enable threads' }
  }

  // Until someone asks the agent something here, the thread goes by the
  // message it is about. The first request then names it, as a new session's
  // first message names the session.
  await actor.sessions.deferNaming(id)
  await actor.messages.broadcastEvent(parentSessionId, { type: 'threads_updated' })
  return { id, anchorMessageUuid, name }
}

/**
 * The threads of a session, newest activity first, each with its live state
 * and whether this viewer has something unread in it: the same projection
 * the session list shows a row's dot from.
 */
export async function listSessionThreads(
  actor: AgentOperations,
  parentSessionId: string,
  viewerId: string,
): Promise<ApiSessionThread[] | ThreadRefusal> {
  if ((await threadParentMetadata(actor, parentSessionId)) === undefined) return PARENT_NOT_FOUND

  const [threads, live, unreadIds, markedUnreadIds] = await Promise.all([
    actor.sessions.threads(parentSessionId),
    actor.live(),
    getSessionIdsWithUnreadNotifications(actor.slug, undefined, viewerId),
    getSessionIdsMarkedUnread(actor.slug, viewerId),
  ])
  const active = new Set(live.activeSessionIds)
  const awaiting = new Set(live.awaitingSessionIds)
  return sortSessionsByActivity(threads, 'newest').map((thread) => ({
    id: thread.id,
    anchorMessageUuid: thread.anchorMessageUuid,
    name: thread.name,
    createdAt: thread.createdAt,
    lastActivityAt: thread.lastActivityAt,
    isActive: active.has(thread.id),
    isAwaitingInput: awaiting.has(thread.id),
    agentJoined: thread.agentJoined,
    hasUnread: unreadIds.has(thread.id) || markedUnreadIds.has(thread.id),
  }))
}
