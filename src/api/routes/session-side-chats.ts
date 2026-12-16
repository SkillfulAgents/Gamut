import { type Context, Hono } from 'hono'
import { z } from 'zod'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { captureException } from '@shared/lib/error-reporting'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import type { TransformedItem } from '@shared/lib/utils/message-transform'
import { mediaResponse, messagesListRequest, pagedMessagesResponse } from '../messages-response'
import { withSessionLifecycle } from '@shared/lib/services/side-chat-lifecycle'
import { installSideChatStreams } from './side-chat-stream'
import { sideChatAnchors, listSideChats, markSideChatRead } from '@shared/lib/services/side-chat-service'
import {
  AgentRead,
  AgentUser,
  getMeetingParticipant,
  getResolvedAgent,
} from '../middleware/auth'

const renameSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict()
const sessionId = z.string().refine(isSessionIdWellFormed)
const filters = z.object({
  projection: z.literal('anchors').optional(),
  childId: sessionId.optional(),
  anchorMessageUuid: z.string().uuid().optional(),
  search: z.string().max(200).optional(),
  cursor: sessionId.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})
const receipt = z.object({ throughMessageUuid: z.string().uuid() }).strict()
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

/** Mounted after authentication and agent resolution. */
export function installSideChatRoutes(host: Hono, annotate: AnnotateMessages) {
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
    if (query.data.projection === 'anchors') {
      return c.json({ chats: await sideChatAnchors(getResolvedAgent(c), c.req.param('sessionId'), getCurrentUserId(c)) })
    }
    return c.json(await listSideChats(getResolvedAgent(c), c.req.param('sessionId'), getCurrentUserId(c), query.data))
  })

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
    if (!parsed.success) return c.json({ error: 'Invalid side chat name' }, 400)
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
  app.post(child + '/read', async (c) => {
    const body = receipt.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid read position' }, 400)
    return scoped(c, async (id) => {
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
  // Only explicitly shared session operations are registered after this guard.
  // They use :sessionId for the child, so all existing tool checks still bind
  // the decision, review or upload to the session that requested it.
  app.use(child + '/*', async (c, next) => {
    const id = sessionId.safeParse(c.req.param('childId'))
    if (!id.success || !(await isCommittedChild(c, id.data))) return unavailable(c)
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
