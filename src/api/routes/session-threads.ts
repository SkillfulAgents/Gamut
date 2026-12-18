import { Hono } from 'hono'
import { z } from 'zod'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { createSessionThread, listSessionThreads } from '@shared/lib/services/session-thread-service'
import { AgentRead, AgentUser, getRequestDeviceId, getResolvedAgent } from '../middleware/auth'

/**
 * Threads of a session: side conversations about one of its messages. Only
 * listing and creating are here. A thread is a session, so replying to it,
 * reading it, streaming it, renaming and deleting it are the ordinary
 * `/:id/sessions/:threadId/…` routes.
 */
export const sessionThreadRoutes = new Hono()

// The id the parent's message list shows the message under. Not required to
// be a uuid: rows the host appends are named by their writer.
const createThreadBodySchema = z.object({ anchorMessageUuid: z.string().min(1).max(128) }).strict()

// GET /api/agents/:id/sessions/:sessionId/threads - The session's threads, newest activity first
sessionThreadRoutes.get('/:id/sessions/:sessionId/threads', AgentRead(), async (c) => {
  const threads = await listSessionThreads(getResolvedAgent(c), c.req.param('sessionId'), getCurrentUserId(c))
  if ('error' in threads) return c.json({ error: threads.error }, threads.status)
  return c.json({ threads })
})

// POST /api/agents/:id/sessions/:sessionId/threads - Open a thread on one message.
// It forks the session; the first reply is then an ordinary send to the new id.
sessionThreadRoutes.post('/:id/sessions/:sessionId/threads', AgentUser(), async (c) => {
  const body = createThreadBodySchema.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'Expected { "anchorMessageUuid": "<message id>" }' }, 400)
  // Who started a session is recorded in auth mode only, as for any session.
  const deviceId = isAuthMode() ? getRequestDeviceId(c) : null
  const thread = await createSessionThread(getResolvedAgent(c), c.req.param('sessionId'), body.data.anchorMessageUuid, {
    ...(isAuthMode() ? { userId: getCurrentUserId(c) } : {}),
    ...(deviceId ? { deviceId } : {}),
  })
  if ('error' in thread) return c.json({ error: thread.error }, thread.status)
  return c.json(thread, 201)
})
