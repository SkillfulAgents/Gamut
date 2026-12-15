import { Hono } from 'hono'
import { AgentRead, AgentUser, getAgentId, getRequestDeviceId, getResolvedAgent } from '../middleware/auth'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { findAgentRuntimeError } from '@shared/lib/agent-runtime-errors/agent-runtime-error'
import { forkSession, type ForkSessionOpts } from '@shared/lib/services/session-fork-service'
import { sideChatListSchema, startSideChatBodySchema } from '@shared/lib/side-chats/side-chat-schema'
import { listSideChats } from '@shared/lib/side-chats/side-chat-service'

/**
 * Side chats on a session's agent answers. Mounted at
 * /api/agents/:id/sessions/:sessionId/side-chats, after Authenticated() and
 * ResolveAgent(). A side chat is a fork of the session up to the end of that
 * answer, kept beside it: the main session goes on as it was, and its agent
 * never sees what was said in one unless someone brings it back.
 */
const sideChatRoutes = new Hono()

// GET / - the side chats started from this session's answers
sideChatRoutes.get('/', AgentRead(), async (c) => {
  const sessionId = c.req.param('sessionId')!
  if (!(await getResolvedAgent(c).sessions.isKnown(sessionId))) return c.json({ error: 'Session not found' }, 404)
  return c.json(sideChatListSchema.parse({ sideChats: await listSideChats(getAgentId(c), sessionId) }))
})

// POST / - start a side chat from an answer; it holds the conversation up to the end of that answer
sideChatRoutes.post('/', AgentUser(), async (c) => {
  const sessionId = c.req.param('sessionId')!
  const body = startSideChatBodySchema.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'Invalid side chat request' }, 400)
  const opts: ForkSessionOpts = { fromMessageId: body.data.messageId, sideChat: true }
  if (isAuthMode()) {
    opts.createdByUserId = getCurrentUserId(c)
    const deviceId = getRequestDeviceId(c)
    if (deviceId) opts.createdByDeviceId = deviceId
  }
  try {
    return c.json(await forkSession(getAgentId(c), sessionId, opts), 201)
  } catch (error) {
    const runtimeError = findAgentRuntimeError(error)
    if (runtimeError) return runtimeError.toHttpResponse()
    console.error('Failed to start side chat:', error)
    return c.json({ error: 'Failed to start side chat' }, 500)
  }
})

export default sideChatRoutes
