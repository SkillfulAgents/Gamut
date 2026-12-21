import { Buffer } from 'node:buffer'
import type { ServerType } from '@hono/node-server'
import { WebSocketServer, type WebSocket } from 'ws'
import { ACCESS_RECHECK_MS } from '../api/lib/agent-access-gate'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getTrustedOrigins } from '@shared/lib/auth/config'
import { resolveAgentRecordWithRole } from '@shared/lib/agent-actor/agent-catalog'
import { WIDGET_SLUG_REGEX } from '@shared/lib/services/artifact-scan'
import { globalFeed, userFeedChannel } from '@shared/lib/notifications/global-feed'
import { background } from '@shared/lib/background'
import { captureException } from '@shared/lib/error-reporting'
import { personColorOf } from '@shared/lib/person-color'
import type { DashboardRef } from '@shared/lib/dashboard-work/service'
import { PointerBatch } from '@shared/lib/dashboard-pointer/pointer-batch'
import { publishDashboardPointer, subscribeToDashboardPointer } from '@shared/lib/dashboard-pointer/pointer-feed'
import {
  DASHBOARD_POINTER_BODY_MAX_BYTES,
  DASHBOARD_POINTER_RATE_LIMIT,
  DASHBOARD_POINTER_RATE_WINDOW_MS,
  DASHBOARD_POINTER_SEND_INTERVAL_MS,
  dashboardPointerReportSchema,
  type DashboardPointerEvent,
  type DashboardPointerReport,
  type DashboardPointerSender,
  type PointerServerMessage,
} from '@shared/lib/dashboard-pointer/pointer-schema'

const CURSOR_PATH = /^\/api\/agents\/([^/]+)\/dashboards\/([^/]+)\/cursors$/
/** How often a connection pings its browser and says a resting position again. */
const TICK_MS = 15_000

interface Admission {
  ref: DashboardRef
  sender: DashboardPointerSender
  /** The same check again, for a connection that outlives the request that passed it. */
  stillAdmitted: () => Promise<boolean>
}

/**
 * Who may open a dashboard's cursors: the `AgentRead` rule (a role on the
 * agent, or a workspace admin) for a real account. Both runtimes bypass Hono
 * for upgrades, so the middleware cannot say it here.
 */
export async function admitCursors(path: string, headers: Headers, host: string): Promise<Admission | { status: number }> {
  if (!isAuthMode()) return { status: 404 }
  const match = CURSOR_PATH.exec(path)
  // A dashboard's slug is its folder name under artifacts.
  if (!match || !WIDGET_SLUG_REGEX.test(match[2]) || match[2].length > 200) return { status: 400 }
  // Every workspace is on one site, so a SameSite cookie is sent with an upgrade from another
  // workspace's page: only the Origin tells them apart. Electron's cloud proxy sends a bearer
  // and no Origin; a cookie with no Origin is never taken.
  const origin = headers.get('origin')
  if (origin) {
    const allowed = await getTrustedOrigins()
    if (!(allowed.length ? allowed.includes(origin) : origin === 'https://' + host || origin === 'http://' + host)) return { status: 403 }
  } else if (!headers.get('authorization')?.startsWith('Bearer ') || headers.has('cookie')) return { status: 403 }
  let slug: string
  try {
    slug = decodeURIComponent(match[1])
  } catch {
    return { status: 400 }
  }
  const { getAuth } = await import('@shared/lib/auth')
  const current = await (await getAuth()).api.getSession({ headers, query: { disableCookieCache: true } })
  if (!current) return { status: 401 }
  const { user } = current
  const resolved = await resolveAgentRecordWithRole(slug, user.id)
  if (!resolved || (user.role !== 'admin' && !resolved.role)) return { status: 403 }
  return {
    ref: { agentSlug: resolved.agent.slug, dashboardSlug: match[2] },
    sender: {
      id: user.id,
      name: user.name.slice(0, 200),
      avatarColor: personColorOf(typeof user.avatarColor === 'string' ? user.avatarColor : null),
    },
    stillAdmitted: async () => !('status' in (await admitCursors(path, headers, host))),
  }
}

/**
 * One browser's connection to one dashboard. It publishes what its browser
 * reports and sends its browser what the others publish, the latest position
 * of each at most once an interval. Nothing is acknowledged either way: a
 * position is replaced by the next one. The socket's lifetime owns every timer
 * and subscription.
 */
export async function serveCursors(ws: WebSocket, { ref, sender, stillAdmitted }: Admission): Promise<void> {
  const tabId = crypto.randomUUID()
  const stop = new AbortController()
  const { signal } = stop
  const batch = new PointerBatch()
  /** Where the others have this person's arrow, as a position, while this tab is the one that placed it. Said again to a newcomer and on each tick. */
  let last: DashboardPointerEvent | null = null
  /** Publications run one after another, so a "left" cannot land before the position it follows. */
  let published: Promise<void> = Promise.resolve()
  let ready = false
  let windowStartedAt = 0
  let reportsInWindow = 0
  let checkedAt = Date.now()
  let lastPong = Date.now()
  let nextBatchAt = 0
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let tick: ReturnType<typeof setInterval> | undefined

  function publish(event: DashboardPointerEvent) {
    published = published
      // After the close only the clear goes out.
      .then(() => (signal.aborted && event.anchor ? undefined : publishDashboardPointer(ref, event)))
      .catch(fail)
    background(published, { name: 'dashboard-pointer.publish' })
  }
  function say(report: DashboardPointerReport) {
    last = report.anchor ? { kind: 'position', anchor: report.anchor, sender, tabId } : null
    publish({ ...report, sender, tabId })
  }
  function close(code: number) {
    if (signal.aborted) return
    stop.abort()
    clearTimeout(flushTimer)
    clearInterval(tick)
    if (last) say({ kind: 'position', anchor: null })
    if (ws.readyState === 1) ws.close(code)
  }
  function fail(error: unknown) {
    // What the peer sent and `ws` refused before this handler saw it (a frame over the limit): theirs, not ours to report.
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code === 'string' && code.startsWith('WS_ERR_')) return close(4400)
    close(1011)
    captureException(error, { tags: { service: 'dashboard-pointer', agentId: ref.agentSlug } })
  }
  function send(message: PointerServerMessage) {
    if (signal.aborted || ws.readyState !== 1) return
    try {
      ws.send(JSON.stringify(message))
    } catch (error) {
      fail(error)
    }
  }

  function flush() {
    if (signal.aborted || flushTimer !== undefined) return
    const wait = nextBatchAt - Date.now()
    if (wait > 0) {
      flushTimer = setTimeout(() => {
        flushTimer = undefined
        flush()
      }, wait)
      return
    }
    const events = batch.take()
    if (!events.length) return
    nextBatchAt = Date.now() + DASHBOARD_POINTER_SEND_INTERVAL_MS
    send({ kind: 'batch', events })
  }

  async function check() {
    checkedAt = Date.now()
    try {
      if (!(await stillAdmitted())) close(4403)
    } catch (error) {
      fail(error)
    }
  }

  function report(text: string) {
    const parsed = dashboardPointerReportSchema.safeParse(parseFrame(text))
    if (!parsed.success || !ready) return close(4400)
    // "Left" is never refused, or the arrow would stay. It costs a publication only after a position that was taken.
    if (!parsed.data.anchor) {
      if (last) say(parsed.data)
      return
    }
    const now = Date.now()
    if (now - windowStartedAt >= DASHBOARD_POINTER_RATE_WINDOW_MS) {
      windowStartedAt = now
      reportsInWindow = 0
    }
    if (++reportsInWindow <= DASHBOARD_POINTER_RATE_LIMIT) say(parsed.data)
  }

  ws.on('error', fail)
  ws.on('close', () => close(1000))
  ws.on('message', (bytes, binary) => {
    if (signal.aborted) return
    if (binary || !Buffer.isBuffer(bytes) || bytes.length > DASHBOARD_POINTER_BODY_MAX_BYTES) return close(4400)
    const text = bytes.toString()
    if (text === 'pong') lastPong = Date.now()
    else report(text)
  })

  try {
    await globalFeed.subscribe(
      [userFeedChannel(sender.id)],
      (event) => {
        if (event.agentSlug !== ref.agentSlug || signal.aborted) return
        if (event.type === 'agent_access_revoked') close(4403)
        else if (event.type === 'agent_members_changed') background(check(), { name: 'dashboard-pointer.access' })
      },
      { signal },
    )
    if (signal.aborted) return
    await subscribeToDashboardPointer(
      ref,
      (event) => {
        if (!ready || signal.aborted) return
        if (event.sender.id === sender.id) {
          // Nobody is shown their own arrow. The person's pointer is in another tab of theirs now: that tab says where it rests from here on.
          if (event.tabId !== tabId && event.anchor) last = null
          return
        }
        // A hello is the server's own, one for each connection it accepts, so every one is answered.
        if (event.kind === 'position' && event.hello && last) publish(last)
        if (batch.push(event, Date.now())) flush()
      },
      { signal },
    )
    if (signal.aborted) return
    ready = true
    send({ kind: 'ready' })
    publish({ kind: 'position', anchor: null, hello: true, sender, tabId })
    tick = setInterval(() => {
      const now = Date.now()
      // Workers do not expose queued bytes. A browser that stopped reading is found by its missing pongs.
      if (now - lastPong > TICK_MS * 2) return close(4408)
      send({ kind: 'ping' })
      if (last) publish(last)
      if (now - checkedAt >= ACCESS_RECHECK_MS) background(check(), { name: 'dashboard-pointer.access' })
    }, TICK_MS)
  } catch (error) {
    fail(error)
  }
}

function parseFrame(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function setupCursorSocket(server: ServerType) {
  if (!isAuthMode()) return
  const upgrades = new WebSocketServer({ noServer: true, maxPayload: DASHBOARD_POINTER_BODY_MAX_BYTES })
  server.on('upgrade', (request, socket, head) => {
    const path = request.url?.split('?')[0]
    if (!path || !CURSOR_PATH.test(path)) return
    const disconnect = () => socket.destroy()
    socket.once('error', disconnect)
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === 'string') headers.set(key, value)
      else if (Array.isArray(value)) headers.set(key, value.join(', '))
    }
    background(
      admitCursors(path, headers, request.headers.host ?? '')
        .then((admission) => {
          if (socket.destroyed) return
          if ('status' in admission) {
            socket.end('HTTP/1.1 ' + admission.status + ' Refused\r\nConnection: close\r\n\r\n')
            return
          }
          socket.off('error', disconnect)
          upgrades.handleUpgrade(request, socket, head, (ws) => {
            background(serveCursors(ws, admission), { name: 'dashboard-pointer.connect' })
          })
        })
        .catch((error) => {
          socket.destroy()
          captureException(error, { tags: { service: 'dashboard-pointer', operation: 'upgrade' } })
        }),
      { name: 'dashboard-pointer.upgrade' },
    )
  })
}
