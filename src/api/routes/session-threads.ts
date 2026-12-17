import { readSessionMentions } from './session-mentions'
import { threadAnchors, threadPage } from '@shared/lib/session-threads/thread-page'
import { z } from 'zod'
import { parseRuntimeOptions } from '@shared/lib/container/runtime-options'
import { getSettings } from '@shared/lib/config/settings'
import { resolveSessionDefaults } from '@shared/lib/services/session-defaults'
import { isThreadAgentMention } from '@shared/lib/session-threads/agent-mention'
import { parseUserSends } from '@shared/lib/utils/user-message-parts'
import { messageTextContent } from '@shared/lib/utils/message-transform'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { AgentRead, AgentUser, getAgentId, getMeetingParticipant, getResolvedAgent } from '../middleware/auth'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import { markThreadNotificationsRead } from '@shared/lib/services/notification-service'
import {
  belongsToThread,
  THREAD_REPLIES_UPDATED_EVENT,
  THREAD_REPLY_MAX,
  type ThreadInvocationStatus,
  threadRepliesResponseSchema,
  threadReplyBodySchema,
  threadReplyQuerySchema,
  threadReadBodySchema,
  threadSummariesResponseSchema,
  threadSourceResponseSchema,
} from '@shared/lib/session-threads/thread-schema'
import {
  ThreadReplyConflict,
  addThreadReply,
  getThread,
  finishThreadInvocation,
  findQueuedReply,
  hasPendingJoin,
  settleQueuedReply,
  type ThreadKey,
  getThreadSource,
  getThreadReply,
  listThreadParticipants,
  threadReplyPage,
  markThreadRead,
} from '@shared/lib/session-threads/thread-service'

/**
 * Threads on a session's messages (Slack's "reply in thread"). Mounted at
 * /api/agents/:id/sessions/:sessionId/threads, after Authenticated() and
 * ResolveAgent(). Sibling discussions share an anchorMessageUuid.
 */
const sessionThreadRoutes = new Hono()

interface Sender {
  name: string
}

async function sessionIsKnown(c: Context, sessionId: string): Promise<boolean> {
  return !getMeetingParticipant(c) && getResolvedAgent(c).sessions.isKnown(sessionId, { excludeSideChats: true })
}

// Deep links can name a discussion before the drawer knows its anchor.
sessionThreadRoutes.get('/:discussionOrAnchorId/source', AgentRead(), async (c) => {
  const sessionId = c.req.param('sessionId')!
  const discussionOrAnchorId = c.req.param('discussionOrAnchorId')
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  const thread = await getThread({ agentSlug: getAgentId(c), sessionId, discussionId: discussionOrAnchorId })
  const id = thread?.anchorMessageUuid ?? discussionOrAnchorId
  const source = await getThreadSource(getResolvedAgent(c), sessionId, id, { preview: true })
  if (!source) return c.json({ error: 'Message not found' }, 404)
  const sender = source.author && isAuthMode() ? (await getUserSummaries([source.author])).get(source.author) : undefined
  return c.json(threadSourceResponseSchema.parse({
    message: { id, type: source.entry.type, sender, content: messageTextContent(source.entry), createdAt: source.entry.timestamp, toolCalls: [] },
  }))
})

// GET / - every thread in the session that has a reply
sessionThreadRoutes.get('/', AgentRead(), async (c) => {
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  const threads = await threadAnchors(getResolvedAgent(c), sessionId, getCurrentUserId(c))
  return c.json(threadSummariesResponseSchema.parse({ threads }))
})

sessionThreadRoutes.get('/page', AgentRead(), zValidator('query', z.object({
  search: z.string().trim().min(1).max(200).optional(),
  anchorMessageUuid: z.uuid().optional(),
  cursor: z.uuid().optional(),
})), async (c) => {
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  return c.json(await threadPage(getResolvedAgent(c), sessionId, getCurrentUserId(c), c.req.valid('query')))
})

// GET /:discussionId - one thread's replies, oldest first
sessionThreadRoutes.get('/:discussionId', AgentRead(), zValidator('query', threadReplyQuerySchema), async (c) => {
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  const key = { agentSlug, sessionId, discussionId: c.req.param('discussionId') }
  return c.json(threadRepliesResponseSchema.parse(await threadReplyPage(key, c.req.valid('query').before, undefined, { viewerId: getCurrentUserId(c) })))
})

// A viewer can acknowledge only replies they can read. Share the deletion guard
// with delivery so a late notification cannot undo an acknowledgment.
sessionThreadRoutes.post('/:discussionId/read', AgentRead(), bodyLimit({ maxSize: 1024 }), zValidator('json', threadReadBodySchema), async (c) => {
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  const discussionId = c.req.param('discussionId')
  const viewerId = getCurrentUserId(c)
  const cursor = c.req.valid('json')
  const key = { agentSlug, sessionId, discussionId }
  const actor = getResolvedAgent(c)
  return withSessionLifecycle(actor, sessionId, async () => {
    if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
    if ('throughAgentMessageUuid' in cursor) {
      const thread = await getThread(key)
      if (!thread?.childId) return c.json({ error: 'Thread not found' }, 404)
      const child = await actor.sessions.metadata(thread.childId)
      if (!belongsToThread(child?.sideChat, key, thread.anchorMessageUuid)) {
        return c.json({ error: 'Thread not found' }, 404)
      }
      const activity = child?.sideChatActivity
      if (!activity?.replyCount || activity.lastMessageUuid !== cursor.throughAgentMessageUuid) {
        return c.json({ error: 'Refresh to read newer replies' }, 409)
      }
      const accepted = await markThreadRead(key, viewerId, { childId: thread.childId, count: activity.replyCount })
      return accepted ? c.json({ ok: true }) : c.json({ error: 'Thread not found' }, 404)
    }
    // Standalone replies all belong to the viewer. Only agent read state needs a cursor there.
    if (!isAuthMode()) return c.json({ ok: true })
    const { throughReplyId } = cursor
    if (!(await markThreadRead(key, viewerId, throughReplyId))) {
      return c.json({ error: 'Reply not found' }, 404)
    }
    await markThreadNotificationsRead(agentSlug, sessionId, discussionId, viewerId, throughReplyId)
    return c.json({ ok: true })
  })
})

function notifyThread(c: Context, key: ThreadKey) {
  const actor = getResolvedAgent(c)
  const userId = getCurrentUserId(c)
  background(
    () => actor.messages.broadcastEvent(key.sessionId, {
      type: THREAD_REPLIES_UPDATED_EVENT, discussionId: key.discussionId, userId,
    }),
    { name: 'session-threads.broadcast-reply' },
  )
}

/** Scoped queue cancellation never removes the human's discussion reply.
 * Repeating a successful cancellation after a lost response is harmless. */
export async function cancelThreadQueueEntry(c: Context, sessionId: string, childId: string, uuid: string) {
  const actor = getResolvedAgent(c)
  return withSessionLifecycle(actor, childId, async () => {
    const row = await findQueuedReply(actor.slug, sessionId, childId, uuid, getCurrentUserId(c))
    if (!row) return null
    if (row.status === 'cancelled') return true
    const key = { agentSlug: actor.slug, sessionId, discussionId: row.discussionId }
    const cancelled = await actor.messages.cancelQueued(childId, uuid)
    await settleQueuedReply(key, uuid, cancelled)
    notifyThread(c, key)
    return cancelled
  })
}

type InvokeThreadAgent = (
  c: Context, key: ThreadKey, replyId: string, mode: 'dispatch' | 'check',
) => Promise<ThreadInvocationStatus | { queuedUuid: string }>

/** Dispatch outside the parent lock. Starting the child will take that lock itself. */
export function createSessionThreadRoutes(invokeThreadAgent: InvokeThreadAgent) {
  const routes = new Hono()
  routes.route('/', sessionThreadRoutes)
  routes.post(
    '/:discussionId/replies',
    AgentUser(),
    bodyLimit({ maxSize: THREAD_REPLY_MAX * 4 + 16 * 1024 }),
    zValidator('json', threadReplyBodySchema),
    async (c) => {
      const agentSlug = getAgentId(c)
      const sessionId = c.req.param('sessionId')!
      const discussionId = c.req.param('discussionId')
      const actor = getResolvedAgent(c)
      const sender = c.get('user' as never) as Sender | undefined
      const userId = getCurrentUserId(c)
      const { text, requestId, recoverRequest, checkOnly, invokeAgent: mentioned, anchorMessageUuid } = c.req.valid('json')
      const key = { agentSlug, sessionId, discussionId }
      const mentions = checkOnly ? null : await readSessionMentions(c, agentSlug, text)
      if (!z.uuid().safeParse(discussionId).success) {
        return c.json({ error: 'Invalid thread ID' }, 400)
      }

      const lock = 'thread-mention:' + JSON.stringify([sessionId, discussionId])
      // Reserve a slot in commit order, then release the parent lock before
      // waiting. Opening the child takes the parent lock itself.
      const claimSlot = (status?: ThreadInvocationStatus) =>
        status === 'pending' || status === 'uncertain' ? actor.locks.acquire(lock) : undefined
      const saved = await withSessionLifecycle(actor, sessionId, async () => {
        if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
        const thread = await getThread(key)
        if (thread && thread.anchorMessageUuid !== anchorMessageUuid) return c.json({ error: 'Thread source mismatch' }, 409)
        // Checking a saved receipt has no recipients. The author still needs
        // current access but a formerly tagged teammate may have left.
        if (!mentions || 'error' in mentions) {
          const receipt = thread && await getThreadReply(key, requestId)
          if (!receipt?.invokeAgent || receipt.importedAuthor || receipt.userId !== userId ||
              (!checkOnly && !recoverRequest && receipt.text !== text)) {
            return mentions ? c.json({ error: mentions.error }, 400) : c.json({ error: 'Receipt not found' }, 404)
          }
          const slot = claimSlot(receipt.invocationStatus)
          if (mentions && !slot) return c.json({ error: mentions.error }, 400)
          return {
            id: requestId, createdAt: receipt.createdAt, replayed: true, invoke: false,
            invocationStatus: receipt.invocationStatus, queuedUuid: receipt.queuedUuid, waitForJoin: false, slot,
          }
        }
        const recipients = mentions.teammates.map(m => m.id)
        const joining = !!thread && !thread.childId && await hasPendingJoin(key)
        const joined = !!thread?.childId
        const invokeAgent = !mentions.silent && (joining || joined || !!mentioned)
        if (invokeAgent && !joined && !joining && !isThreadAgentMention(text, actor.name)) {
          // A delivery check can refer to a mention accepted before the agent was renamed.
          const receipt = thread && await getThreadReply(key, requestId)
          if (!receipt?.invokeAgent || receipt.userId !== userId || receipt.text !== text) {
            return c.json({ error: 'Mention the agent to bring it into this thread' }, 400)
          }
        }
        const source = await getThreadSource(actor, sessionId, anchorMessageUuid)
        if (!source) return c.json({ error: 'Message not found' }, 404)
        const taggedUserIds = !thread && source.author && source.entry.type === 'user'
          ? parseUserSends(messageTextContent(source.entry)).flatMap((send) =>
            send.mentions.flatMap((m) => (m.kind === 'user' ? [m.id] : [])),
          )
          : []
        let runtime = thread?.runtime ?? parseRuntimeOptions(await actor.sessions.metadata(sessionId))
        if (!thread && !runtime.model) {
          const defaults = await resolveSessionDefaults(await getSettings(), agentSlug)
          runtime = parseRuntimeOptions(await defaults.resolve(runtime))
        }
        const reply = await addThreadReply({
          ...key, userId, text, taggedUserIds, requestId, recoverRequest, invokeAgent, anchorMessageUuid, runtime,
          followUp: joined || joining,
        }).catch(error => {
          if (error instanceof ThreadReplyConflict) return null
          throw error
        })
        if (!reply) return c.json({ error: 'Reply conflict' }, 409)
        const saved = {
          ...reply,
          slot: claimSlot(reply.invocationStatus),
          waitForJoin: joining && reply.invoke,
        }
        if (reply.replayed) return saved

        notifyThread(c, key)
        if (!isAuthMode()) trackServerEvent('thread_reply_sent', { ...key, replyLength: text.length, recipientCount: 0 })
        // Schedule a separate turn on the guard. Deletion may already be waiting,
        // and delivery failure must never turn a saved reply into a retry.
        if (isAuthMode() && sender) {
          background(withSessionLifecycle(actor, sessionId, async () => {
            if (!(await sessionIsKnown(c, sessionId))) return
            const recipientUserIds = await listThreadParticipants(key, source.author, reply.id, userId, recipients)
            trackServerEvent('thread_reply_sent', {
              ...key, replyLength: text.length, recipientCount: recipientUserIds.length,
            })
            if (recipientUserIds.length) {
              await notificationManager.triggerThreadReply({
                ...key, replyId: reply.id, recipientUserIds, senderName: sender.name, text: mentions.text,
              })
            }
          }).catch(error => {
            captureException(error, { tags: { service: 'session-threads', operation: 'notify-reply', agentSlug, sessionId } })
          }), { name: 'session-threads.notify-reply' })
        }
        return saved
      })
      if (saved instanceof Response) return saved

      let invocationStatus = saved.invocationStatus
      let queuedUuid = saved.queuedUuid
      if (saved.slot) {
        const token = await saved.slot
        try {
          // The joining request may have failed or still lack an acknowledgement.
          // A plain reply is durable either way. It must never start a child.
          const blocked = saved.waitForJoin && !(await getThread(key))?.childId
          const result = blocked ? 'failed' : await invokeThreadAgent(c, key, saved.id, saved.invoke ? 'dispatch' : 'check')
            .catch(error => {
              captureException(error, { tags: { service: 'session-threads', operation: 'invoke', agentSlug, sessionId } })
              return 'uncertain' as const
            })
          if (typeof result === 'object') queuedUuid = result.queuedUuid
          const status = typeof result === 'object' ? 'delivered' : result
          // A check can return a failure only after it has been persisted.
          // Rewriting it here could overwrite a concurrent retry's new claim.
          if (saved.invoke || status !== 'failed') await finishThreadInvocation(key, saved.id, status, queuedUuid)
          invocationStatus = status
          notifyThread(c, key)
        } catch (error) {
          // If writing the outcome fails, leave the original claim in place for a check.
          captureException(error, { tags: { service: 'session-threads', operation: 'receipt', agentSlug, sessionId } })
        } finally {
          await actor.locks.release(lock, token)
        }
      }
      return c.json({ id: saved.id, createdAt: saved.createdAt.toISOString(), invocationStatus, queuedUuid }, saved.replayed ? 200 : 201)
    },
  )
  return routes
}
