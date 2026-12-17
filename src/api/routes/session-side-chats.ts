import { type Context, type Env, Hono } from 'hono'
import { matchedRoutes, routePath } from 'hono/route'
import type { SessionMetadata } from '@shared/lib/types/agent'
import { z } from 'zod'
import { captureException } from '@shared/lib/error-reporting'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import {
  AgentRead,
  AgentUser,
  getMeetingParticipant,
  getResolvedAgent,
} from '../middleware/auth'

const renameSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict()
const sessionId = z.string().refine(isSessionIdWellFormed)
const root = '/:id/sessions/:sessionId/side-chats'
const child = root + '/:childId'

// An invalidation failure must never invite a repeat send after delivery.
async function notify(parentId: string, id: string, actor: ReturnType<typeof getResolvedAgent>) {
  try {
    await actor.sessions.notifySideChat(parentId, id)
  } catch (error) {
    captureException(error, { tags: { service: 'side-chat', operation: 'notify', sessionId: id } })
  }
}

function unavailable(c: Context) {
  return c.json({ error: 'Session not found' }, 404)
}

// Match Hono's registered method and template, never a caller-supplied URL
// suffix. New session routes stay closed to children until explicitly shared.
export const threadActions: ReadonlySet<string> = new Set([
  'GET messages',
  'GET media/:ref',
  'GET stream',
  'GET subagents',
  'GET subagent/:agentId/messages',
  'GET subagent/:agentId/media/:ref',
  'DELETE queued-messages/:uuid',
  'GET browser-credentials',
  'GET login-request',
  'GET login-request/vault',
  'POST answer-question',
  'POST autofill-browser-credential',
  'POST browser-credentials/check',
  'POST browser-credentials/verify',
  'POST capability-review',
  'POST complete-browser-input',
  'POST complete-login',
  'POST computer-use',
  'POST computer-use/revoke',
  'POST decline-integration-setup',
  'POST fill-login',
  'POST fill-login-credential',
  'POST interrupt',
  'POST login-request/method',
  'POST login-via',
  'POST login-way',
  'POST provide-connected-account',
  'POST provide-file',
  'POST provide-remote-mcp',
  'POST provide-secret',
  'POST run-script',
  'POST tasks/:taskId/stop',
  'POST upload-file',
])

export type SessionActionEnv = { Variables: { threadParentId?: string } }

export async function canReadChild(c: Context, binding: NonNullable<SessionMetadata['sideChat']>) {
  return !binding.pending && !binding.preparing && !getMeetingParticipant(c) &&
    getResolvedAgent(c).sessions.isKnown(binding.parentSessionId, { excludeSideChats: true })
}

/** Mounted after authentication and agent resolution. */
export function installSideChatRoutes<E extends Env>(host: Hono<E>) {
  const app = new Hono<SessionActionEnv>()
  app.use('/:id/sessions/:sessionId/*', AgentRead(), async (c, next) => {
    const id = c.req.param('sessionId')
    if (!id || !sessionId.safeParse(id).success) return unavailable(c)
    const prefix = routePath(c).slice(0, -1)
    const detail = prefix.slice(0, -1)
    // A host can mount catch-all routes after the API, as the web build does
    // for static files and its SPA fallback. They match every request, so the
    // handler is the last match inside this session, never simply the last.
    const target = matchedRoutes(c).findLast(({ path }) =>
      !path.endsWith('*') && (path === detail || path.startsWith(prefix)))?.path ?? ''
    // Detail verifies the same binding with the metadata it already fetches.
    if (c.req.method === 'GET' && target === detail) return next()
    const binding = await getResolvedAgent(c).sessions.threadBinding(id)
    if (!binding) return next()
    if (!target.startsWith(prefix) || !threadActions.has(c.req.method + ' ' + target.slice(prefix.length)) ||
        !await canReadChild(c, binding)) return unavailable(c)
    c.set('threadParentId', binding.parentSessionId)
    return next()
  })

  app.patch(child, AgentUser(), async c => {
    const parsed = renameSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid thread name' }, 400)
    const id = c.req.param('childId')
    if (!id || !isSessionIdWellFormed(id)) return unavailable(c)
    const actor = getResolvedAgent(c)
    return withSessionLifecycle(actor, id, async () => {
      const binding = await actor.sessions.threadBinding(id)
      if (!binding || binding.parentSessionId !== c.req.param('sessionId') || !await canReadChild(c, binding))
        return unavailable(c)
      await actor.sessions.rename(id, parsed.data.name)
      await notify(binding.parentSessionId, id, actor)
      return c.json({ id, name: parsed.data.name })
    })
  })
  host.route('/', app)
}
