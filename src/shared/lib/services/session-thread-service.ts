/**
 * Threads: side conversations about one message of a session.
 *
 * A thread is nothing but a child session, a fork of its parent through one
 * message, whose metadata carries `thread`. This file only creates one and
 * lists a parent's; every reply, read, rename and delete is the ordinary
 * session route on the child's id. Nothing else stores thread state.
 */
import { randomUUID } from 'node:crypto'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { automatedSender, ContainerNotFoundError } from '@shared/lib/container/types'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { sortSessionsByActivity } from '@shared/lib/session-ordering'
import type { SessionMetadata } from '@shared/lib/types/agent'
import type { ApiCreatedSessionThread, ApiSessionThread } from '@shared/lib/types/api'
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'
import { getSessionIdsWithUnreadNotifications } from './notification-service'
import { deleteSessionAndRecords } from './session-deletion'
import { runtimeChoices } from './session-fork-service'
import { getSessionIdsMarkedUnread } from './session-unread-service'

/** Why a thread request was refused, as the route answers it. */
interface ThreadRefusal {
  status: 404 | 409
  error: string
}

const PARENT_NOT_FOUND: ThreadRefusal = { status: 404, error: 'Session not found' }

/**
 * Written into a thread whose copy ends at a request the agent has not
 * answered. Nothing in such a copy says the request is the main session's, so
 * at the first reply the thread's agent would carry it out a second time.
 * True whether the main session is still on the request, was stopped or failed.
 */
const UNANSWERED_REQUEST_NOTE = `${SYSTEM_MESSAGE_PREFIX}This is a side thread about the request above. That request is the main session's, which may still be working on it: do not carry it out here. Answer what is asked in this thread.`

/** The parent's metadata, or undefined when the id is not a session a thread can hang from. */
async function threadParentMetadata(actor: AgentOperations, sessionId: string): Promise<SessionMetadata | null | undefined> {
  const parent = await actor.sessions.getWithMetadata(sessionId)
  // A thread has no threads of its own: nesting is not offered.
  if (!parent || parent.metadata?.thread) return undefined
  return parent.metadata
}

/**
 * Open a thread on one message of `parentSessionId`: fork the parent through
 * that message's turn into a new session, and register it as the parent's
 * thread. The first reply is then an ordinary send to the new id.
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
    return { status: 409, error: 'A thread cannot start on an answer the agent has not finished' }
  }
  // Only now: a request that is refused above does not wake the agent.
  await actor.container.start()

  let forked: { id: string } | null
  try {
    forked = await actor.sessions.fork(parentSessionId, boundary.upToMessageId)
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return PARENT_NOT_FOUND
    throw error
  }
  // An agent image from before this fork: a full copy would hand the thread
  // everything said after the message, so there is no thread.
  if (!forked) return { status: 409, error: 'Restart the agent to enable threads' }

  const { id } = forked
  const name = boundary.anchorText || 'Thread'
  try {
    await actor.sessions.register(id, name, {
      thread: { parentSessionId, anchorMessageUuid },
      ...runtimeChoices(parentMetadata),
      ...(createdBy.userId ? { createdByUserId: createdBy.userId } : {}),
      ...(createdBy.deviceId ? { createdByDeviceId: createdBy.deviceId } : {}),
    })
    if (boundary.endsAtUnansweredRequest) {
      // Transcript only: it asks the agent for nothing, and is read with the first reply.
      await actor.messages.deliver({
        sessionId: id,
        content: UNANSWERED_REQUEST_NOTE,
        uuid: randomUUID(),
        options: { shouldQuery: false },
        context: { sender: automatedSender('thread-unanswered-request-note') },
      })
    }
  } catch (error) {
    // Unregistered, the copy is an ordinary session in every list; without
    // its note, a thread whose first reply repeats the request.
    await deleteSessionAndRecords(actor.slug, id).catch((cleanupError) => {
      console.error(`thread: delete of the unfinished copy ${id} failed`, cleanupError)
      captureException(cleanupError, { tags: { area: 'threads', op: 'remove-copy' }, extra: { agentSlug: actor.slug, sessionId: id } })
    })
    throw error
  }

  // Until someone asks the agent something here, the thread goes by the
  // message it is about. The first request then names it, as a new session's
  // first message names the session.
  await actor.sessions.deferNaming(id)
  // A session list read between the copy and its registration shows the copy: it reads again.
  globalFeed.publish({ type: 'session_updated', agentSlug: actor.slug, sessionId: id })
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
    lastActivityAt: thread.lastActivityAt,
    isActive: active.has(thread.id),
    isAwaitingInput: awaiting.has(thread.id),
    agentJoined: thread.agentJoined,
    hasUnread: unreadIds.has(thread.id) || markedUnreadIds.has(thread.id),
  }))
}
