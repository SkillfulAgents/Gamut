import { z } from 'zod'
import { parseRuntimeOptions } from '@shared/lib/container/runtime-options'
import { getSettings } from '@shared/lib/config/settings'
import { resolveSessionDefaults } from '@shared/lib/services/session-defaults'
import { isThreadAgentMention } from '@shared/lib/session-threads/agent-mention'
import { parseMentions } from '@shared/lib/utils/mentions'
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
  addThreadReply,
  getThread,
  finishThreadInvocation,
  findQueuedReply,
  hasPendingJoin,
  settleQueuedReply,
  type ThreadKey,
  getThreadSource,
  searchThreadSources,
  listThreadParticipants,
  threadReplyPage,
  markThreadRead,
  listThreadSummaries,
} from '@shared/lib/session-threads/thread-service'

/**
 * Threads on a session's messages (Slack's "reply in thread"). Mounted at
 * /api/agents/:id/sessions/:sessionId/threads, after Authenticated() and
 * ResolveAgent(). The route parameter parentMessageUuid is the stable
 * discussion ID, which can differ from the original message for siblings.
 */
const sessionThreadRoutes = new Hono()

interface Sender {
  name: string
}

async function sessionIsKnown(c: Context, sessionId: string): Promise<boolean> {
  return !getMeetingParticipant(c) && getResolvedAgent(c).sessions.isKnown(sessionId, { excludeSideChats: true })
}

// A deep link can open a teammate discussion before its source page is loaded.
sessionThreadRoutes.get('/:parentMessageUuid/source', AgentRead(), async (c) => {
  const sessionId = c.req.param('sessionId')!
  const parentMessageUuid = c.req.param('parentMessageUuid')
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  const thread = await getThread({ agentSlug: getAgentId(c), sessionId, parentMessageUuid })
  const id = thread?.anchorMessageUuid ?? parentMessageUuid
  const source = await getThreadSource(getResolvedAgent(c), sessionId, id)
  if (!source) return c.json({ error: 'Message not found' }, 404)
  const sender = source.author && isAuthMode() ? (await getUserSummaries([source.author])).get(source.author) : undefined
  return c.json(threadSourceResponseSchema.parse({
    message: { id, type: source.entry.type, sender, content: messageTextContent(source.entry), createdAt: source.entry.timestamp, toolCalls: [] },
  }))
})

// GET / - every thread in the session that has a reply
sessionThreadRoutes.get('/', AgentRead(), async (c) => {
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  return c.json(threadSummariesResponseSchema.parse({ threads: await listThreadSummaries(agentSlug, sessionId, getCurrentUserId(c)) }))
})

sessionThreadRoutes.get('/source-matches', AgentRead(), zValidator('query', z.object({
  search: z.string().trim().min(1).max(200),
})), async (c) => {
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  return c.json({ matches: await searchThreadSources(getResolvedAgent(c), sessionId, c.req.valid('query').search) })
})

// GET /:parentMessageUuid - one thread's replies, oldest first
sessionThreadRoutes.get('/:parentMessageUuid', AgentRead(), zValidator('query', threadReplyQuerySchema), async (c) => {
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  const key = { agentSlug, sessionId, parentMessageUuid: c.req.param('parentMessageUuid') }
  return c.json(threadRepliesResponseSchema.parse(await threadReplyPage(key, c.req.valid('query').before, undefined, { viewerId: getCurrentUserId(c) })))
})

// A viewer can acknowledge only replies they can read. Share the deletion guard
// with delivery so a late notification cannot undo an acknowledgment.
sessionThreadRoutes.post('/:parentMessageUuid/read', AgentRead(), bodyLimit({ maxSize: 1024 }), zValidator('json', threadReadBodySchema), async (c) => {
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  const parentMessageUuid = c.req.param('parentMessageUuid')
  const viewerId = getCurrentUserId(c)
  const { throughReplyId } = c.req.valid('json')
  return withSessionLifecycle(getResolvedAgent(c), sessionId, async () => {
    if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
    // Standalone replies all belong to the viewer. Only agent read state needs a cursor there.
    if (!isAuthMode()) return c.json({ ok: true })
    if (!(await markThreadRead({ agentSlug, sessionId, parentMessageUuid }, viewerId, throughReplyId))) {
      return c.json({ error: 'Reply not found' }, 404)
    }
    await markThreadNotificationsRead(agentSlug, sessionId, parentMessageUuid, viewerId, throughReplyId)
    return c.json({ ok: true })
  })
})

function notifyThread(c: Context, key: ThreadKey) {
  const actor = getResolvedAgent(c)
  const userId = getCurrentUserId(c)
  background(
    () => actor.messages.broadcastEvent(key.sessionId, {
      type: THREAD_REPLIES_UPDATED_EVENT, parentMessageUuid: key.parentMessageUuid, userId,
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
    const key = { agentSlug: actor.slug, sessionId, parentMessageUuid: row.parentMessageUuid }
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
    '/:parentMessageUuid/replies',
    AgentUser(),
    bodyLimit({ maxSize: THREAD_REPLY_MAX * 4 + 16 * 1024 }),
    zValidator('json', threadReplyBodySchema),
    async (c) => {
      const agentSlug = getAgentId(c)
      const sessionId = c.req.param('sessionId')!
      const parentMessageUuid = c.req.param('parentMessageUuid')
      const actor = getResolvedAgent(c)
      const sender = c.get('user' as never) as Sender | undefined
      const userId = getCurrentUserId(c)
      const { text, requestId, recoverUpload, invokeAgent: mentioned, anchorMessageUuid } = c.req.valid('json')
      const key = { agentSlug, sessionId, parentMessageUuid }
      const mentions = parseMentions(text)
      const recipients = mentions.mentions.flatMap(m => m.kind === 'user' ? [m.id] : [])
      if (!z.uuid().safeParse(parentMessageUuid).success) {
        return c.json({ error: 'Invalid thread ID' }, 400)
      }

      const lock = 'thread-mention:' + JSON.stringify([sessionId, parentMessageUuid])
      const saved = await withSessionLifecycle(actor, sessionId, async () => {
        if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
        const thread = await getThread(key)
        const joining = !!thread && !thread.childId && await hasPendingJoin(key)
        const joined = !!thread?.childId
        const invokeAgent = !mentions.silent && (joining || joined || !!mentioned)
        if (invokeAgent && !joined && !joining && !isThreadAgentMention(text, actor.name)) {
          return c.json({ error: 'Mention the agent to bring it into this discussion' }, 400)
        }
        if (thread && thread.anchorMessageUuid !== anchorMessageUuid) return c.json({ error: 'Thread source mismatch' }, 409)
        const source = await getThreadSource(actor, sessionId, anchorMessageUuid)
        if (!source) return c.json({ error: 'Message not found' }, 404)
        const taggedUserIds = !thread && source.entry.type === 'user'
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
          ...key, userId, text, taggedUserIds, requestId, recoverUpload, invokeAgent, anchorMessageUuid, runtime,
          followUp: joined || joining,
        }).catch(error => {
          if (error instanceof Error && error.message === 'Reply conflict') return null
          throw error
        })
        if (!reply) return c.json({ error: 'Reply conflict' }, 409)
        // Queue the lock acquisition in commit order, but release the parent
        // guard before waiting. Child creation itself acquires the parent.
        const saved = {
          ...reply,
          slot: reply.invoke || reply.invocationStatus === 'pending' || reply.invocationStatus === 'uncertain'
            ? actor.locks.acquire(lock)
            : undefined,
          waitForJoin: joining && reply.invoke,
        }
        if (reply.replayed) return saved

        notifyThread(c, key)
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
                ...key, replyId: reply.id, recipientUserIds, senderName: sender.name, text: mentions.cleanText,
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
          await finishThreadInvocation(key, saved.id, status, queuedUuid)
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
