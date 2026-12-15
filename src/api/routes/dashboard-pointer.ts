/**
 * Teammates' cursors on a shared dashboard: a browser posts where its pointer
 * is, and follows where everyone else's are. Mounted on the agents router
 * (under its `Authenticated()` and `ResolveAgent()`).
 *
 * Anyone with a role on the agent takes part (`AgentRead`), Viewers included:
 * a cursor says where someone is looking, which needs no right to instruct the
 * agent. Who a report is from comes from the session, never the body.
 *
 * Nothing is stored and nothing is replayed. Outside auth mode there is one
 * principal and nobody to show a cursor to, so a report is accepted and
 * dropped and there is no stream.
 */
import type { Context, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { globalFeed, userFeedChannel } from '@shared/lib/notifications/global-feed'
import { canStillReadAgent } from '@shared/lib/services/agent-acl-role'
import { ACCESS_RECHECK_MS } from '../lib/agent-access-gate'
import { dashboardRef } from '../lib/dashboard-ref'
import { isAuthMode } from '@shared/lib/auth/mode'
import type { Subscription } from '@shared/lib/app-state'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import {
  admitDashboardPointerReport,
  publishDashboardPointer,
  subscribeToDashboardPointer,
} from '@shared/lib/dashboard-pointer/pointer-feed'
import {
  DASHBOARD_POINTER_BODY_MAX_BYTES,
  DASHBOARD_POINTER_STREAM_EVENT,
  dashboardPointerKey,
  dashboardPointerReportSchema,
  type DashboardPointerEvent,
  type DashboardPointerSender,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import { toUserSender, type UserSenderSource } from '@shared/lib/services/user-profile-service'
import { AgentRead } from '../middleware/auth'
import { JsonBodyTooLargeError, readLimitedJsonBody } from '../lib/read-limited-json-body'
import { waitForClientGone } from '../lib/wait-for-client-gone'

/** The schema's own bound on a name; a longer one is cut, not refused, so a long name never silences a cursor. */
const SENDER_NAME_MAX = 200
const LIVE_PING_MS = 15_000
/**
 * Cursors and "look here" presses one stream holds for a client that reads
 * slower than they arrive. Past it new ones are dropped until the client
 * catches up. Far above an honest dashboard (the overlay draws eight arrows);
 * it bounds a member who posts under many tab ids.
 */
const LIVE_WAITING_MAX = 256

function senderOf(c: Context): DashboardPointerSender {
  const { id, name, avatarColor } = toUserSender(c.get('user' as never) as UserSenderSource)
  // A meeting participant's stand-in user has no name.
  return { id, name: (name ?? '').slice(0, SENDER_NAME_MAX), avatarColor }
}

/**
 * The frames waiting for one client. Only the newest position of a cursor is
 * worth sending, so a position replaces the one still waiting for that cursor:
 * a slow client gets fewer positions, never stale ones, and the backlog cannot
 * grow past one frame per cursor. A "look" is an event of its own and waits
 * its turn. Exported for its test.
 */
export function createLiveFrames(write: (event: DashboardPointerEvent) => Promise<void>): { push(event: DashboardPointerEvent): void; close(): void } {
  const waiting = new Map<string, DashboardPointerEvent>()
  let looks = 0
  let writing = false
  let closed = false
  const drain = async (): Promise<void> => {
    writing = true
    try {
      while (!closed) {
        const next = waiting.entries().next()
        if (next.done) break
        waiting.delete(next.value[0])
        await write(next.value[1])
      }
    } finally {
      writing = false
    }
  }
  return {
    push(event: DashboardPointerEvent): void {
      if (closed) return
      // A look gets a key of its own so it neither replaces nor is replaced by a position.
      const key = event.kind === 'position' ? dashboardPointerKey(event) : `look:${looks++}`
      if (!waiting.has(key) && waiting.size >= LIVE_WAITING_MAX) return
      // A hello still waiting is a question nobody has been asked yet: the position that replaces it carries it on.
      const replaced = waiting.get(key)
      const next = event.kind === 'position' && replaced?.kind === 'position' && replaced.hello ? { ...event, hello: true as const } : event
      // Re-inserted, not updated in place: the cursor that moved last is sent last.
      waiting.delete(key)
      waiting.set(key, next)
      if (!writing) background(drain(), { name: 'dashboard-pointer-route.write-events' })
    },
    close(): void {
      closed = true
      waiting.clear()
    },
  }
}

export function registerDashboardPointerRoutes(agents: Hono): void {
  // POST /api/agents/:id/dashboards/:dashboardSlug/pointer - where the caller's pointer is, or a "look here"
  agents.post('/:id/dashboards/:dashboardSlug/pointer', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    let body: unknown
    try {
      body = await readLimitedJsonBody(c.req.raw, DASHBOARD_POINTER_BODY_MAX_BYTES)
    } catch (error) {
      if (error instanceof JsonBodyTooLargeError) return c.json({ error: 'Payload Too Large' }, 413)
      throw error
    }
    const report = dashboardPointerReportSchema.safeParse(body)
    if (!report.success) return c.json({ error: 'Invalid pointer report' }, 400)
    // One principal: there is nobody else to show a cursor to.
    if (!isAuthMode()) return c.json({ ok: true })

    const sender = senderOf(c)
    try {
      const hit = await admitDashboardPointerReport(ref.agentSlug, sender.id)
      if (!hit.admitted) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((hit.resetAt - Date.now()) / 1000))))
        return c.json({ error: 'Too many pointer reports' }, 429)
      }
      await publishDashboardPointer(ref, { ...report.data, sender })
    } catch (error) {
      captureException(error, { tags: { service: 'dashboard-pointer', operation: 'publish' }, extra: { agentId: ref.agentSlug, dashboardSlug: ref.dashboardSlug } })
      return c.json({ error: 'Failed to send pointer' }, 500)
    }
    return c.json({ ok: true })
  })

  // GET /api/agents/:id/dashboards/:dashboardSlug/live - SSE: everyone's cursor events on this dashboard
  agents.get('/:id/dashboards/:dashboardSlug/live', AgentRead(), async (c) => {
    const clientSignal = c.req.raw.signal
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    // Nothing is ever published here outside auth mode. 204 also tells an
    // EventSource not to reconnect.
    if (!isAuthMode()) return c.body(null, 204)

    const userId = getCurrentUserId(c)
    return streamSSE(c, async (stream) => {
      // The client left while it was being authorized: nothing to set up for it.
      if (clientSignal.aborted) return
      // Ends the subscription the moment the client is gone, also one still being set up then.
      const following = new AbortController()
      const finished = waitForClientGone(clientSignal, stream).then(() => following.abort())
      // A membership change during a read needs another read before forwarding resumes.
      // Discard transient frames while checking, including any still queued for a slow reader.
      let checking = false
      let changed = false
      const recheck = async () => {
        if (checking) {
          changed = true
          return
        }
        checking = true
        try {
          do {
            changed = false
            if (!await canStillReadAgent(userId, ref.agentSlug)) stream.abort()
          } while (changed && !stream.aborted)
        } catch (error) {
          stream.abort()
          captureException(error, { tags: { service: 'dashboard-pointer', operation: 'access' } })
        } finally {
          checking = false
        }
      }
      const refresh = () => background(recheck(), { name: 'dashboard-pointer-route.check-access' })
      const frames = createLiveFrames(async (event) => {
        if (!checking && !stream.aborted) await stream.writeSSE({ event: DASHBOARD_POINTER_STREAM_EVENT, data: JSON.stringify(event) })
      })
      let ping: ReturnType<typeof setInterval> | null = null
      let access: Subscription | undefined
      let subscription: Subscription | undefined
      try {
        // Follow before checking to close the gap after AgentRead.
        access = await globalFeed.subscribe([userFeedChannel(userId)], event => {
          if (event.agentSlug !== ref.agentSlug) return
          if (event.type === 'agent_access_revoked') stream.abort()
          else if (event.type === 'agent_members_changed' && access) refresh()
        }, { signal: following.signal })
        if (stream.aborted) return
        await recheck()
        if (stream.aborted) return
        subscription = await subscribeToDashboardPointer(ref, (event) => frames.push(event), { signal: following.signal })
        // The first bytes: they tell the client the stream is open, and that
        // events published from now on reach it.
        if (!stream.aborted) await stream.writeSSE({ event: 'ready', data: '' })
        let elapsed = 0
        ping = setInterval(() => {
          if (stream.aborted) return
          elapsed += LIVE_PING_MS
          if (elapsed >= ACCESS_RECHECK_MS) {
            elapsed = 0
            refresh()
          }
          background(stream.writeSSE({ event: 'ping', data: '' }), { name: 'dashboard-pointer-route.write-ping' })
        }, LIVE_PING_MS)
        await finished
      } catch (error) {
        // The channel could not be followed; the client reconnects.
        captureException(error, { tags: { service: 'dashboard-pointer', operation: 'subscribe' }, extra: { agentId: ref.agentSlug, dashboardSlug: ref.dashboardSlug } })
      } finally {
        if (ping) clearInterval(ping)
        following.abort()
        frames.close()
        await Promise.all([access?.unsubscribe(), subscription?.unsubscribe()])
      }
    })
  })
}
