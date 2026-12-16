import { parseUserSends } from '@shared/lib/utils/user-message-parts'
import { messageTextContent } from '@shared/lib/utils/message-transform'
import { getMeetingParticipant } from '../middleware/auth'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { AgentRead, AgentUser, getAgentId, getResolvedAgent } from '../middleware/auth'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import { listAgentMembers } from '@shared/lib/services/agent-members-service'
import {
  THREAD_REPLIES_UPDATED_EVENT,
  THREAD_REPLY_MAX,
  threadRepliesResponseSchema,
  threadReplyBodySchema,
  threadSummariesResponseSchema,
} from '@shared/lib/session-threads/thread-schema'
import {
  addThreadReply,
  getMessageAuthorUserId,
  listThreadParticipants,
  listThreadReplies,
  listThreadSummaries,
} from '@shared/lib/session-threads/thread-service'

/**
 * Threads on a session's messages (Slack's "reply in thread"). Mounted at
 * /api/agents/:id/sessions/:sessionId/threads, after Authenticated() and
 * ResolveAgent(). Replies stay outside the agent transcript. A main
 * message can explicitly share a reference through a selected reply.
 *
 * Auth mode only: a thread is between teammates, who exist nowhere else.
 */
const sessionThreadRoutes = new Hono()

interface Sender {
  id: string
  name: string
}

async function sessionIsKnown(c: Context, sessionId: string): Promise<boolean> {
  return !getMeetingParticipant(c) && getResolvedAgent(c).sessions.isKnown(sessionId, { excludeSideChats: true })
}

// GET / - every thread in the session that has a reply
sessionThreadRoutes.get('/', AgentRead(), async (c) => {
  if (!isAuthMode()) return c.json(threadSummariesResponseSchema.parse({ threads: [] }))
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  return c.json(threadSummariesResponseSchema.parse({ threads: await listThreadSummaries(agentSlug, sessionId) }))
})

// GET /:parentMessageUuid - one thread's replies, oldest first
sessionThreadRoutes.get('/:parentMessageUuid', AgentRead(), async (c) => {
  if (!isAuthMode()) return c.notFound()
  const agentSlug = getAgentId(c)
  const sessionId = c.req.param('sessionId')!
  if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
  const replies = await listThreadReplies({ agentSlug, sessionId, parentMessageUuid: c.req.param('parentMessageUuid') })
  return c.json(threadRepliesResponseSchema.parse({ replies }))
})

// POST /:parentMessageUuid/replies - reply in the thread, telling everyone in it
sessionThreadRoutes.post(
  '/:parentMessageUuid/replies',
  AgentUser(),
  bodyLimit({ maxSize: THREAD_REPLY_MAX * 4 + 16 * 1024 }),
  zValidator('json', threadReplyBodySchema),
  async (c) => {
    if (!isAuthMode()) return c.notFound()
    const agentSlug = getAgentId(c)
    const sessionId = c.req.param('sessionId')!
    const parentMessageUuid = c.req.param('parentMessageUuid')
    if (!(await sessionIsKnown(c, sessionId))) return c.json({ error: 'Session not found' }, 404)
    // A thread hangs off a message a person wrote in this session.
    if (!(await getMessageAuthorUserId(agentSlug, sessionId, parentMessageUuid))) {
      return c.json({ error: 'Message not found' }, 404)
    }

    const sender = c.get('user' as never) as Sender
    const userId = getCurrentUserId(c)
    const body = c.req.valid('json')
    const members = new Set((await listAgentMembers(agentSlug)).map((member) => member.id))
    const key = { agentSlug, sessionId, parentMessageUuid }

    // Only the persisted message can establish recipients. A replier cannot
    // subscribe unrelated team members by adding IDs to a request.
    const entry = await getResolvedAgent(c).messages.findLastEntry(sessionId, { kind: 'user', uuid: parentMessageUuid })
    if (entry?.type !== 'user' || ('isMeta' in entry && entry.isMeta) || entry.forkedFrom)
      return c.json({ error: 'Message not found' }, 404)
    const tagged = parseUserSends(messageTextContent(entry)).flatMap((send) =>
      send.mentions.flatMap((m) => (m.kind === 'user' ? [m.id] : [])),
    )
    const reply = await addThreadReply({
      ...key,
      userId,
      text: body.text,
      taggedUserIds: tagged.filter((id) => members.has(id)),
    })

    // Everyone the thread involves who can still open the agent, but not
    // the person replying. Best-effort: the reply is already saved.
    const recipients = (await listThreadParticipants(key)).filter((id) => id !== userId && members.has(id))
    for (const recipientUserId of recipients) {
      try {
        await notificationManager.triggerThreadReply({
          sessionId,
          agentSlug,
          replyId: reply.id,
          recipientUserId,
          senderName: sender.name,
          text: body.text,
        })
      } catch (error) {
        captureException(error, { tags: { component: 'session-threads', operation: 'notify-reply' }, level: 'warning' })
      }
    }
    // Every window on the session redraws the thread and its row.
    background(
      getResolvedAgent(c).messages.broadcastEvent(sessionId, { type: THREAD_REPLIES_UPDATED_EVENT, parentMessageUuid, userId }),
      { name: 'session-threads.broadcast-reply' },
    )
    // No names or text: analytics must not carry PII.
    trackServerEvent('thread_reply_sent', {
      agentSlug,
      sessionId,
      parentMessageUuid,
      replyLength: body.text.length,
      recipientCount: recipients.length,
    })

    return c.json({ id: reply.id, createdAt: reply.createdAt.toISOString() }, 201)
  },
)

export default sessionThreadRoutes
