import { RuntimeOptionsSchema, type RuntimeOptions } from '@shared/lib/container/runtime-options'
import { notifySessionMentions, readSessionMentions } from './session-mentions'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import type { StartSessionRequest } from '@shared/lib/agent-actor'
import { findAgentRuntimeError } from '@shared/lib/agent-runtime-errors/agent-runtime-error'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { captureException } from '@shared/lib/error-reporting'
import { insertMessageAuthorBestEffort } from '@shared/lib/services/message-author'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import { transcriptSenders } from '@shared/lib/services/message-author-annotation-service'
import { SIDE_CHAT_PAGE_SIZE } from '@shared/lib/services/side-chat-context'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import { installSideChatStreams } from './side-chat-stream'
import { deleteSessionAndRecords } from '@shared/lib/services/session-deletion'
import { listSideChats, markSideChatRead, startSideChat } from '@shared/lib/services/side-chat-service'
import type { SessionMetadata } from '@shared/lib/types/agent'
import {
  AgentAdmin,
  AgentRead,
  AgentUser,
  getMeetingParticipant,
  getResolvedAgent,
  getRequestDeviceId,
} from '../middleware/auth'

const createSchema = z
  .object({
    ...RuntimeOptionsSchema.shape,
    requestId: z.string().uuid(),
    anchorMessageUuid: z.string().uuid(),
    message: z.string().trim().min(1),
  })
  .strict()
const renameSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict()
const replySchema = z
  .object({ ...RuntimeOptionsSchema.shape, shouldQuery: z.boolean().optional(), content: z.string().trim().min(1) })
  .strict()
const sessionId = z.string().refine(isSessionIdWellFormed)
const filters = z.object({
  anchorMessageUuid: z.string().uuid().optional(),
  search: z.string().max(200).optional(),
  cursor: sessionId.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})
const receipt = z.object({ throughMessageUuid: z.string().uuid() }).strict()
const root = '/:id/sessions/:sessionId/side-chats'
const child = root + '/:childId'

interface SessionHandlers {
  prepare(
    c: Context,
    message: string,
    parent: SessionMetadata | null,
    options: RuntimeOptions,
  ): Promise<StartSessionRequest | Response>
  send(c: Context, id: string): Promise<Response>
  stop(c: Context, id: string): Promise<Response>
}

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

/** Mounted after authentication and agent resolution. */
export function installSideChatRoutes(host: Hono, handlers: SessionHandlers) {
  const app = new Hono()
  // A child never acts as a normal session, even through the legacy raw-log,
  // media or event handlers. Apply this before the ordinary session routes.
  app.use('/:id/sessions/:sessionId/*', AgentRead(), async (c, next) => {
    const id = c.req.param('sessionId')
    if (!id || !sessionId.safeParse(id).success) return unavailable(c)
    if (await getResolvedAgent(c).sessions.isSideChat(id)) return unavailable(c)
    return next()
  })

  app.use(root + '/*', async (c, next) => {
    if (getMeetingParticipant(c)) return unavailable(c)
    if (!(await getResolvedAgent(c).sessions.isKnown(c.req.param('sessionId')!))) return unavailable(c)
    return next()
  })

  installSideChatStreams(app)
  app.get(root, async (c) => {
    const query = filters.safeParse(c.req.query())
    if (!query.success) return c.json({ error: 'Invalid side chat filter' }, 400)
    return c.json(await listSideChats(getResolvedAgent(c), c.req.param('sessionId'), getCurrentUserId(c), query.data))
  })

  app.post(root, AgentUser(), async (c) => {
    const parsed = createSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid side chat request' }, 400)
    const actor = getResolvedAgent(c)
    const { message, requestId, anchorMessageUuid } = parsed.data
    const parentSessionId = c.req.param('sessionId')
    const userId = getCurrentUserId(c)
    try {
      const mentions = await readSessionMentions(c, actor.slug, message)
      if ('error' in mentions) return c.json({ error: mentions.error }, 400)
      const launch = await handlers.prepare(c, message, await actor.sessions.metadata(parentSessionId), parsed.data)
      if (launch instanceof Response) return launch
      if (isAuthMode()) {
        const device = getRequestDeviceId(c)
        launch.metadata = { createdByUserId: userId, ...(device ? { createdByDeviceId: device } : {}) }
      }
      const created = await startSideChat(actor, {
        parentSessionId,
        requestId,
        anchorMessageUuid,
        launch,
        userId,
        question: mentions.text,
        agentName: actor.name,
      })
      if (isAuthMode() && (!created.replayed || created.recovered)) {
        await withSessionLifecycle(actor, created.id, async () => {
          const meta = await actor.sessions.metadata(created.id)
          if (meta?.sideChat?.parentSessionId !== parentSessionId) return
          await insertMessageAuthorBestEffort({
            id: created.initialMessageUuid,
            sessionId: created.id,
            agentSlug: actor.slug,
            userId,
          })
        })
      }
      // A retry can supply different text. Never notify someone tagged only by a retry.
      if (!created.replayed)
        await notifySessionMentions(c, mentions, {
          agentSlug: actor.slug,
          agentName: actor.name,
          sessionId: created.id,
          messageUuid: created.initialMessageUuid,
        })
      if (!created.replayed || created.recovered) await notify(parentSessionId, created.id, actor)
      return c.json(created, created.replayed ? 200 : 201)
    } catch (error) {
      const runtime = findAgentRuntimeError(error)
      if (runtime) return runtime.toHttpResponse()
      if (error instanceof Error) {
        switch (error.message) {
          case 'Parent session unavailable':
          case 'No nested side chats':
          case 'Original answer unavailable':
            return unavailable(c)
          case 'Request already used on another answer':
          case 'Side chat acceptance pending':
            return c.json({ error: error.message }, 409)
        }
      }
      captureException(error, { tags: { service: 'side-chat', operation: 'start' } })
      return c.json({ error: 'Could not start side chat' }, 500)
    }
  })

  async function scoped(c: Context, handle: SessionHandlers['send'], lock = false) {
    const actor = getResolvedAgent(c)
    const id = sessionId.safeParse(c.req.param('childId'))
    if (!id.success) return unavailable(c)
    const check = async () => {
      const meta = await actor.sessions.metadata(id.data)
      if (!meta?.sideChat || meta.sideChat.pending || meta.sideChat.parentSessionId !== c.req.param('sessionId')) {
        return unavailable(c)
      }
      return handle(c, id.data)
    }
    return lock ? withSessionLifecycle(actor, id.data, check) : check()
  }

  app.get(child, (c) =>
    scoped(c, async (_, id) => {
      const actor = getResolvedAgent(c)
      const found = await actor.sessions.getWithMetadata(id)
      if (!found) return unavailable(c)
      const live = await actor.sessions.live(id)
      return c.json({ ...found.session, isActive: live.isActive, isAwaitingInput: live.isAwaitingInput })
    }),
  )
  app.get(child + '/messages', (c) =>
    scoped(c, async (_, id) => {
      const before = z.string().uuid().optional().safeParse(c.req.query('before'))
      if (!before.success) return c.json({ error: 'Invalid side chat cursor' }, 400)
      const actor = getResolvedAgent(c)
      const turns = await actor.messages.sideChatTurns(id, c.req.param('sessionId')!, before.data)
      const senders = isAuthMode()
        ? await transcriptSenders(
            actor.slug,
            id,
            turns.filter((turn) => turn.type === 'user').map((turn) => turn.uuid),
          )
        : undefined
      return c.json({
        turns: turns.map((turn) => ({ ...turn, sender: senders?.get(turn.uuid) })),
        before: turns.length === SIDE_CHAT_PAGE_SIZE ? turns[0].uuid : undefined,
      })
    }),
  )
  app.post(child + '/messages', AgentUser(), async (c) => {
    const body = replySchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid side chat reply' }, 400)
    return scoped(
      c,
      async (_, id) => {
        const response = await handlers.send(c, id)
        if (response.ok) await notify(c.req.param('sessionId')!, id, getResolvedAgent(c))
        return response
      },
      true,
    )
  })
  app.patch(child, AgentUser(), async (c) => {
    const parsed = renameSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid side chat name' }, 400)
    return scoped(
      c,
      async (_, id) => {
        await getResolvedAgent(c).sessions.rename(id, parsed.data.name)
        await notify(c.req.param('sessionId')!, id, getResolvedAgent(c))
        return c.json({ id, name: parsed.data.name })
      },
      true,
    )
  })
  app.post(child + '/read', async (c) => {
    const body = receipt.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid read position' }, 400)
    return scoped(c, async (_, id) => {
      const accepted = await markSideChatRead(
        getResolvedAgent(c),
        c.req.param('sessionId')!,
        id,
        getCurrentUserId(c),
        body.data.throughMessageUuid,
      )
      return accepted ? c.json({ success: true }) : c.json({ error: 'Refresh to read newer replies' }, 409)
    })
  })
  app.delete(child, AgentAdmin(), (c) =>
    scoped(c, async (_, id) => {
      const actor = getResolvedAgent(c)
      if (!(await deleteSessionAndRecords(actor.slug, id))) return unavailable(c)
      await notify(c.req.param('sessionId')!, id, actor)
      return c.body(null, 204)
    }),
  )
  app.post(child + '/interrupt', AgentUser(), (c) => scoped(c, handlers.stop))
  // Only explicitly shared session operations are registered after this guard.
  // They use :sessionId for the child, so all existing tool checks still bind
  // the decision, review or upload to the session that requested it.
  app.use(child + '/*', async (c, next) => {
    const id = sessionId.safeParse(c.req.param('childId'))
    if (!id.success) return unavailable(c)
    const chat = (await getResolvedAgent(c).sessions.metadata(id.data))?.sideChat
    if (!chat || chat.pending || chat.parentSessionId !== c.req.param('sessionId')) return unavailable(c)
    await next()
  })
  host.route('/', app)
}

export function sessionActionPaths<T extends string>(suffix: T) {
  return [
    `/:id/sessions/:sessionId/${suffix}` as const,
    `/:id/sessions/:parentId/side-chats/:sessionId/${suffix}` as const,
  ]
}
