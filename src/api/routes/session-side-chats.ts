import { type Context, type Env, Hono } from 'hono'
import { routePath } from 'hono/route'
import { z } from 'zod'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { captureException } from '@shared/lib/error-reporting'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import type { TransformedItem } from '@shared/lib/utils/message-transform'
import { mediaResponse, messagesListRequest, pagedMessagesResponse } from '../messages-response'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import { installSideChatStreams } from './side-chat-stream'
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

type AnnotateMessages = (items: TransformedItem[], actor: AgentOperations, id: string) => Promise<void>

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
// Reads of the transcript, media and stream still require their bounded routes.
const threadActions = new Set([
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

/** Mounted after authentication and agent resolution. */
export function installSideChatRoutes<E extends Env>(host: Hono<E>, annotate: AnnotateMessages) {
  const app = new Hono<SessionActionEnv>()
  // A child never acts as a normal session, even through the legacy raw-log,
  // media or event handlers. Apply this before the ordinary session routes.
  app.use('/:id/sessions/:sessionId/*', AgentRead(), async (c, next) => {
    const id = c.req.param('sessionId')
    if (!id || !sessionId.safeParse(id).success) return unavailable(c)
    const { sessions } = getResolvedAgent(c)
    if (!await sessions.isSideChat(id)) return next()
    const prefix = routePath(c).slice(0, -1) // strip the guard's trailing *
    const target = routePath(c, -1)
    if (getMeetingParticipant(c) || !target.startsWith(prefix) ||
        !threadActions.has(c.req.method + ' ' + target.slice(prefix.length))) return unavailable(c)

    const binding = (await sessions.metadata(id))?.sideChat
    if (!binding || binding.pending) return unavailable(c)
    const parent = binding.parentSessionId
    if (!await sessions.isKnown(parent, { excludeSideChats: true })) return unavailable(c)
    // Queue withdrawal must check the original author's SQL row in this parent.
    c.set('threadParentId', parent)
    return next()
  })

  app.use(root + '/*', async (c, next) => {
    if (getMeetingParticipant(c)) return unavailable(c)
    if (!(await getResolvedAgent(c).sessions.isKnown(c.req.param('sessionId')!))) return unavailable(c)
    return next()
  })

  installSideChatStreams(app)

  async function isCommittedChild(c: Context, id: string) {
    const chat = (await getResolvedAgent(c).sessions.metadata(id))?.sideChat
    return !!chat && !chat.pending && chat.parentSessionId === c.req.param('sessionId')
  }

  async function scoped(c: Context, handle: (id: string) => Promise<Response>, lock = false) {
    const actor = getResolvedAgent(c)
    const id = sessionId.safeParse(c.req.param('childId'))
    if (!id.success) return unavailable(c)
    const check = async () => {
      if (!(await isCommittedChild(c, id.data))) return unavailable(c)
      return handle(id.data)
    }
    return lock ? withSessionLifecycle(actor, id.data, check) : check()
  }

  app.get(child, (c) =>
    scoped(c, async (id) => {
      const actor = getResolvedAgent(c)
      const found = await actor.sessions.getWithMetadata(id)
      if (!found) return unavailable(c)
      const live = await actor.sessions.live(id)
      return c.json({ ...found.session, isActive: live.isActive, isAwaitingInput: live.isAwaitingInput })
    }),
  )
  // Never use the legacy full-list path for a child. The actor verifies the
  // accepted first send before returning any page, delta or media bytes.
  app.get(child + '/messages', (c) =>
    scoped(c, async (id) => {
      const paging = messagesListRequest(c)
      if (paging && !paging.success) return c.json({ error: 'Invalid pagination' }, 400)
      const actor = getResolvedAgent(c)
      try {
        return await pagedMessagesResponse(c, actor, id, paging?.data ?? {},
          items => annotate(items, actor, id), { parentSessionId: c.req.param('sessionId')! })
      } catch (error) {
        if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
        throw error
      }
    }),
  )
  app.get(child + '/media/:ref', (c) =>
    scoped(c, async (id) => {
      try {
        return await mediaResponse(c, getResolvedAgent(c), id, { parentSessionId: c.req.param('sessionId')! })
      } catch (error) {
        if (c.req.raw.signal.aborted) return new Response(null, { status: 499 })
        throw error
      }
    }),
  )
  app.patch(child, AgentUser(), async (c) => {
    const parsed = renameSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid thread name' }, 400)
    return scoped(
      c,
      async (id) => {
        await getResolvedAgent(c).sessions.rename(id, parsed.data.name)
        await notify(c.req.param('sessionId')!, id, getResolvedAgent(c))
        return c.json({ id, name: parsed.data.name })
      },
      true,
    )
  })
  // Subagent history also uses the parent-scoped transcript path.
  app.use(child + '/*', async (c, next) => {
    const id = sessionId.safeParse(c.req.param('childId'))
    if (!id.success || !(await isCommittedChild(c, id.data))) return unavailable(c)
    await next()
  })
  host.route('/', app)
}

export function subagentPaths<T extends 'subagents' | 'subagent/:agentId/messages' | 'subagent/:agentId/media/:ref'>(suffix: T) {
  return [
    `/:id/sessions/:sessionId/${suffix}` as const,
    `/:id/sessions/:parentId/side-chats/:sessionId/${suffix}` as const,
  ]
}
