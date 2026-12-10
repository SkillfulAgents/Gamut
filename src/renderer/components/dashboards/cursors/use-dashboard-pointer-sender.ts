/**
 * Tells the server where this tab's pointer is on a dashboard.
 *
 * A position is a hint with a short life: the latest one wins, a lost one is
 * replaced by the next, and nothing is retried or shown to the person.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { apiFetch } from '@renderer/lib/api'
import {
  DASHBOARD_POINTER_ALONE_INTERVAL_MS,
  DASHBOARD_POINTER_BACKOFF_MS,
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_KEEPALIVE_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_SEND_INTERVAL_MS,
  dashboardPointerAnchorSchema,
  type DashboardPointerAnchor,
  type DashboardPointerReport,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import { dashboardRoute, type DashboardAnchorPoint } from '@shared/lib/dashboard-inspect-schema'
import { useDashboardFramePointer } from '../comments/dashboard-frame'

/**
 * One id per tab, for as long as the page lives. It tells this person's tabs
 * apart, so each is its own cursor, and lets this tab drop the stream's echo
 * of its own reports.
 */
export const POINTER_TAB_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto
  ? crypto.randomUUID()
  : `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`

/** Well under the keepalive, so a report that never answers costs a moment, not the cursor. */
const REPORT_TIMEOUT_MS = 10_000

/**
 * Sends one report. `pageIsGoing`: the request has to outlive the page. Never
 * rejects. Resolves to how long to send nothing more, in ms, when the server
 * refused the report or could not take it; anything else is "sent".
 */
export type PostPointerReport = (report: DashboardPointerReport, pageIsGoing: boolean) => Promise<number | void>

export interface DashboardPointerSender {
  /** The pointer is here now, or (null) it left the dashboard. */
  position: (anchor: DashboardPointerAnchor | null) => void
  /** A deliberate "look here": sent at once. False when it was not sent: one came just before it, or the server asked for quiet. */
  look: (anchor: DashboardPointerAnchor) => boolean
  /**
   * Another tab was heard on this dashboard (`key`: its cursor's key). While
   * none has been heard lately this tab is alone and sends slowly; one heard
   * for the first time is answered, so it learns at once that it is not alone.
   */
  heardTeammate: (key: string) => void
  /**
   * Says this tab is here, with or without a pointer on the dashboard, so the others stop sending slowly.
   * Called once this tab's own stream is open: the others answer, and the answer has to be heard.
   */
  hello: () => void
  /** The cursor ends now, without waiting its turn: the tab is hidden, the view or the page is going away. */
  leave: (pageIsGoing?: boolean) => void
  dispose: () => void
}

function sameAnchor(a: DashboardPointerAnchor | null, b: DashboardPointerAnchor | null): boolean {
  if (a === null || b === null) return a === b
  return a.selector === b.selector && a.fx === b.fx && a.fy === b.fy && a.route === b.route
}

/**
 * The sending rules, apart from React so they can be tested with fake timers:
 * - the latest position wins, one request in flight at a time, at most one per
 *   `DASHBOARD_POINTER_SEND_INTERVAL_MS`;
 * - a pointer resting on the dashboard repeats its position every
 *   `DASHBOARD_POINTER_KEEPALIVE_MS`, which is how a late arrival learns of it;
 * - "left" is said once, and only if a position was said before it;
 * - a "look" at most every `DASHBOARD_POINTER_LOOK_INTERVAL_MS`: the page says
 *   when one happened, and a page is not trusted to say it rarely;
 * - after a report the server refused, nothing but "left" is sent for a while,
 *   so a limit, a lost role or an outage is not met with ten requests a second;
 * - while no other tab has been heard for `DASHBOARD_POINTER_EXPIRY_MS` this
 *   tab is alone, and a moving pointer is reported only every
 *   `DASHBOARD_POINTER_ALONE_INTERVAL_MS`. So that tabs can hear each other,
 *   one with no pointer on the dashboard repeats "no cursor" at the keepalive's
 *   pace, and a tab heard for the first time is answered at once.
 */
export function createDashboardPointerSender(post: PostPointerReport, tabId: string = POINTER_TAB_ID): DashboardPointerSender {
  /** What the others last heard: null is "no cursor". */
  let said: DashboardPointerAnchor | null = null
  let pending: { anchor: DashboardPointerAnchor | null } | null = null
  let inFlight = false
  let lastSentAt = -Infinity
  let lastLookAt = -Infinity
  /** Nothing is sent before this: the server refused a report. */
  let quietUntil = -Infinity
  /** The others may not have what `said` says: the report of it was refused. */
  let unheard = false
  /** When each other tab was last heard. Bounded by what the stream delivers: the server caps a person's reports. */
  const teammates = new Map<string, number>()
  let sendTimer: ReturnType<typeof setTimeout> | null = null
  let keepaliveTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const alone = () => {
    const now = Date.now()
    for (const [key, heardAt] of teammates) {
      if (now - heardAt < DASHBOARD_POINTER_EXPIRY_MS) return false
      teammates.delete(key)
    }
    return true
  }

  /** Says again what the others last heard, "no cursor" included, unless something newer is already on its way. */
  const sayAgain = () => {
    if (disposed || pending !== null) return
    pending = { anchor: said }
    flush(true)
  }

  const armKeepalive = () => {
    if (keepaliveTimer !== null) clearTimeout(keepaliveTimer)
    keepaliveTimer = null
    if (disposed) return
    keepaliveTimer = setTimeout(() => {
      keepaliveTimer = null
      sayAgain()
      // A repeat that had nothing to send (one was already waiting) still leaves the next one due.
      if (keepaliveTimer === null) armKeepalive()
    }, DASHBOARD_POINTER_KEEPALIVE_MS)
  }

  const flush = (repeat = false) => {
    if (disposed || pending === null || inFlight || sendTimer !== null) return
    const { anchor } = pending
    // "Left" does not wait for the interval or for a quiet the server asked for: it is one request, and without
    // it the others keep an arrow nobody is behind.
    // A repeat is one request whoever is there; a move is paced by whether anyone is there to see it.
    const interval = repeat || !alone() ? DASHBOARD_POINTER_SEND_INTERVAL_MS : DASHBOARD_POINTER_ALONE_INTERVAL_MS
    const wait = anchor === null ? 0 : Math.max(lastSentAt + interval, quietUntil) - Date.now()
    if (wait > 0) {
      sendTimer = setTimeout(() => { sendTimer = null; flush(repeat) }, wait)
      return
    }
    pending = null
    // The pointer came back to where the others already have it: nothing to say.
    if (!repeat && !unheard && sameAnchor(anchor, said)) return
    // "Left" for a position the others never got is nothing to say either.
    if (!repeat && anchor === null && said === null) { unheard = false; return }
    said = anchor
    unheard = false
    inFlight = true
    if (anchor !== null) lastSentAt = Date.now()
    armKeepalive()
    void post({ kind: 'position', tabId, anchor }, false).then((quietMs) => {
      inFlight = false
      if (anchor !== null && typeof quietMs === 'number' && quietMs > 0) {
        quietUntil = Date.now() + quietMs
        unheard = true
        // Said again once the quiet is over, unless something newer is waiting by then.
        if (pending === null && said !== null) pending = { anchor: said }
      }
      flush()
    })
  }

  return {
    heardTeammate(key) {
      if (disposed) return
      const now = Date.now()
      const wasAlone = alone()
      const known = now - (teammates.get(key) ?? -Infinity) < DASHBOARD_POINTER_EXPIRY_MS
      teammates.set(key, now)
      // No longer alone: a move waiting out the slow interval goes at the usual pace.
      if (wasAlone && sendTimer !== null) {
        clearTimeout(sendTimer)
        sendTimer = null
        flush()
      }
      if (!known) sayAgain()
    },
    hello() {
      sayAgain()
    },
    position(anchor) {
      if (disposed) return
      pending = { anchor }
      flush()
    },
    look(anchor) {
      const now = Date.now()
      if (disposed || now < quietUntil || now - lastLookAt < DASHBOARD_POINTER_LOOK_INTERVAL_MS) return false
      // A look is also where the pointer is, so the keepalive repeats this spot.
      said = anchor
      pending = null
      lastSentAt = lastLookAt = now
      armKeepalive()
      void post({ kind: 'look', tabId, anchor }, false).then((quietMs) => {
        if (typeof quietMs !== 'number' || quietMs <= 0) return
        quietUntil = Date.now() + quietMs
        // The others have neither the ring nor the spot: the spot is said again after the quiet.
        unheard = true
        if (pending === null && said !== null) { pending = { anchor: said }; flush() }
      })
      return true
    },
    leave(pageIsGoing = false) {
      if (disposed) return
      if (sendTimer !== null) clearTimeout(sendTimer)
      sendTimer = null
      // One request at a time, "left" included: sent beside a position still on its way, or with the next
      // position right behind it, the two could land in the other order and leave the wrong one standing.
      if (!pageIsGoing) {
        pending = { anchor: null }
        flush()
        return
      }
      // A page that is going cannot wait its turn.
      pending = null
      if (said === null) return
      said = null
      armKeepalive()
      void post({ kind: 'position', tabId, anchor: null }, true)
    },
    dispose() {
      disposed = true
      pending = null
      teammates.clear()
      if (sendTimer !== null) clearTimeout(sendTimer)
      if (keepaliveTimer !== null) clearTimeout(keepaliveTimer)
      sendTimer = keepaliveTimer = null
    },
  }
}

function postPointerReport(agentSlug: string, dashboardSlug: string): PostPointerReport {
  const path = `/api/agents/${encodeURIComponent(agentSlug)}/dashboards/${encodeURIComponent(dashboardSlug)}/pointer`
  return (report, pageIsGoing) => apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
    keepalive: pageIsGoing,
    signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
  }).then((response) => {
    if (response.ok) return
    const asked = Number(response.headers.get('Retry-After'))
    return Number.isFinite(asked) && asked > 0 ? Math.max(asked * 1000, DASHBOARD_POINTER_BACKOFF_MS) : DASHBOARD_POINTER_BACKOFF_MS
  }, () => DASHBOARD_POINTER_BACKOFF_MS)
}

/**
 * What the page said the pointer is over, as an anchor that may be sent to
 * teammates. Null for one the page should not have written (the shapes are a
 * change request's, `dashboardPointerAnchorSchema`): the page's word is checked
 * here as it will be on the server, so a page cannot make this tab post junk.
 */
export function pointedAnchor(pointed: { anchor: DashboardAnchorPoint; url: string; basePath?: string }): DashboardPointerAnchor | null {
  const parsed = dashboardPointerAnchorSchema.safeParse({ ...pointed.anchor, route: dashboardRoute(pointed.url, pointed.basePath) })
  return parsed.success ? parsed.data : null
}

/**
 * While `enabled`, reports this tab's pointer on the dashboard as its page
 * says it, and says "left" when the pointer leaves, the page in the frame goes
 * (a reload, a refresh: `frameLoads`, `frameReady`), this page goes away or the
 * view unmounts. The new page says where the pointer is with its next move.
 */
export function useDashboardPointerSender({ agentSlug, dashboardSlug, frameRef, frameLoads, frameReady, enabled, onLook }: {
  agentSlug: string
  dashboardSlug: string
  frameRef: RefObject<HTMLIFrameElement | null>
  frameLoads: number
  frameReady: boolean
  enabled: boolean
  /** A "look here" was sent. */
  onLook?: () => void
}): Pick<DashboardPointerSender, 'heardTeammate' | 'hello'> {
  const sender = useRef<DashboardPointerSender | null>(null)
  const heardTeammate = useCallback((key: string) => sender.current?.heardTeammate(key), [])
  const hello = useCallback(() => sender.current?.hello(), [])

  useEffect(() => {
    if (!enabled) return
    const created = createDashboardPointerSender(postPointerReport(agentSlug, dashboardSlug))
    sender.current = created
    const onPageHide = () => created.leave(true)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      sender.current = null
      // At once, not behind a request in flight: nothing is left to send it afterwards.
      created.leave(true)
      created.dispose()
    }
  }, [agentSlug, dashboardSlug, enabled])

  // The page that said where the pointer was is going or gone, and it cannot say so itself.
  // Not when the new page becomes ready: by then it may already have said where the pointer is.
  useEffect(() => { sender.current?.leave() }, [frameLoads])
  useEffect(() => { if (!frameReady) sender.current?.leave() }, [frameReady])

  useDashboardFramePointer(frameRef, enabled, {
    onPointer: (pointer) => {
      const anchor = pointer.at && pointedAnchor(pointer.at)
      if (anchor) sender.current?.position(anchor)
      else sender.current?.leave()
    },
    onLook: (look) => {
      const anchor = pointedAnchor(look)
      if (anchor && sender.current?.look(anchor)) onLook?.()
    },
  })
  return { heardTeammate, hello }
}
