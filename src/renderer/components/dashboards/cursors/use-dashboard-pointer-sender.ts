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
  DASHBOARD_POINTER_ANSWER_INTERVAL_MS,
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

/** Other tabs remembered as heard. Far above an honest dashboard; it bounds a member posting under many tab ids. */
const TEAMMATES_HEARD_MAX = 64

/** The longest quiet a `Retry-After` can ask for: the header is the server's word, and a timer has a ceiling. */
const REPORT_QUIET_MAX_MS = 60_000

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
  /** A deliberate "look here": sent at its turn, ahead of anything waiting. False when it is not sent: one came just before it, or the server asked for quiet. */
  look: (anchor: DashboardPointerAnchor) => boolean
  /**
   * Another tab was heard on this dashboard (`key`: its cursor's key). While
   * none has been heard lately this tab is alone and sends slowly. `hello`: it
   * asked where everyone is, and is answered with what this tab last said.
   */
  heardTeammate: (key: string, hello?: boolean) => void
  /**
   * Asks the others where they are, and says where this tab is ("no cursor"
   * included), so that they stop sending slowly. Called each time this tab's
   * own stream opens: what was said before it could listen went unheard.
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
 *   pace, and a tab's hello is answered (at most once a second, since a
 *   teammate's browser decides how often it says hello).
 */
export function createDashboardPointerSender(post: PostPointerReport, tabId: string = POINTER_TAB_ID): DashboardPointerSender {
  /** What the others last heard: null is "no cursor". */
  let said: DashboardPointerAnchor | null = null
  /** The one report waiting its turn. `repeat`: it says again what was said, so it is sent even though nothing changed. */
  let pending: { anchor: DashboardPointerAnchor | null; repeat: boolean } | null = null
  /** A look waiting its turn. Its own slot: the position that follows a look must not replace it. */
  let pendingLook: DashboardPointerAnchor | null = null
  let inFlight = false
  let lastSentAt = -Infinity
  let lastLookAt = -Infinity
  let lastAnswerAt = -Infinity
  /** Nothing is sent before this: the server refused a report. */
  let quietUntil = -Infinity
  /** The others may not have what `said` says: the report of it was refused. */
  let unheard = false
  /** The next position report asks the others to say where they are. */
  let helloDue = false
  /** When each other tab was last heard, oldest first. A key is the sender's word, so the map is capped. */
  const teammates = new Map<string, number>()
  let sendTimer: ReturnType<typeof setTimeout> | null = null
  let keepaliveTimer: ReturnType<typeof setTimeout> | null = null
  let answerTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const alone = () => {
    const now = Date.now()
    // Oldest first (a key heard again moves to the end), so the first one still fresh ends the search.
    for (const [key, heardAt] of teammates) {
      if (now - heardAt < DASHBOARD_POINTER_EXPIRY_MS) return false
      teammates.delete(key)
    }
    return true
  }

  /** Says again what the others last heard, "no cursor" included. Something newer already waiting says it as well. */
  const sayAgain = () => {
    if (disposed) return
    if (pending === null) pending = { anchor: said, repeat: true }
    flush()
  }

  const armKeepalive = () => {
    if (keepaliveTimer !== null) clearTimeout(keepaliveTimer)
    keepaliveTimer = null
    if (disposed) return
    keepaliveTimer = setTimeout(() => {
      keepaliveTimer = null
      sayAgain()
      // Nothing was sent just now (a request is in flight, or the quiet is on): the next one is still due.
      if (keepaliveTimer === null) armKeepalive()
    }, DASHBOARD_POINTER_KEEPALIVE_MS)
  }

  const flush = () => {
    if (disposed || inFlight) return
    // A look goes before whatever waits (it happened first) and waits for no interval, only for its turn.
    if (pendingLook !== null) {
      const anchor = pendingLook
      pendingLook = null
      // A look is also where the pointer is, so the keepalive repeats this spot.
      said = anchor
      unheard = false
      inFlight = true
      lastSentAt = Date.now()
      armKeepalive()
      void post({ kind: 'look', tabId, anchor }, false).then((quietMs) => {
        inFlight = false
        if (typeof quietMs === 'number' && quietMs > 0) {
          quietUntil = Date.now() + quietMs
          // The others have neither the ring nor the spot: the spot is said again after the quiet.
          unheard = true
          if (pending === null && said !== null) pending = { anchor: said, repeat: false }
        }
        flush()
      })
      return
    }
    if (pending === null || sendTimer !== null) return
    const { repeat } = pending
    // A repeat says what the others last heard when it is sent, not when it was asked for: a look may have gone between.
    const anchor = repeat ? said : pending.anchor
    // "Left" does not wait for the interval or for a quiet the server asked for: it is one request, and without
    // it the others keep an arrow nobody is behind. A repeated "no cursor" is not that, and waits like the rest.
    const left = anchor === null && !repeat
    // A repeat or a hello is one request whoever is there; a move is paced by whether anyone is there to see it.
    const interval = repeat || helloDue || !alone() ? DASHBOARD_POINTER_SEND_INTERVAL_MS : DASHBOARD_POINTER_ALONE_INTERVAL_MS
    const wait = left ? 0 : Math.max(lastSentAt + interval, quietUntil) - Date.now()
    if (wait > 0) {
      sendTimer = setTimeout(() => { sendTimer = null; flush() }, wait)
      return
    }
    pending = null
    // Where the others already have it (the pointer came back, or "left" for a cursor they never got): nothing to say.
    if (!repeat && !unheard && !helloDue && sameAnchor(anchor, said)) return
    const hello = helloDue
    helloDue = false
    said = anchor
    unheard = false
    inFlight = true
    if (!left) lastSentAt = Date.now()
    armKeepalive()
    void post({ kind: 'position', tabId, anchor, ...(hello ? { hello: true as const } : {}) }, false).then((quietMs) => {
      inFlight = false
      // A refused "left" is taken as said: there is nothing better to do with it, and the "no cursor"
      // keepalive says it again.
      if (!left && typeof quietMs === 'number' && quietMs > 0) {
        quietUntil = Date.now() + quietMs
        unheard = true
        // Nothing but "left" is sent during the quiet, a look that was waiting included.
        pendingLook = null
        if (hello) helloDue = true
        // A move is said again once the quiet is over, unless something newer is waiting by then.
        // A refused repeat is not retried: the keepalive brings the next one.
        if (!repeat && pending === null && said !== null) pending = { anchor: said, repeat: false }
      }
      flush()
    })
  }

  /** Answers a hello, at most once per interval: a late one is answered at the interval's end, not dropped. */
  const answer = () => {
    const wait = lastAnswerAt + DASHBOARD_POINTER_ANSWER_INTERVAL_MS - Date.now()
    if (wait <= 0) {
      lastAnswerAt = Date.now()
      sayAgain()
    } else if (answerTimer === null) {
      answerTimer = setTimeout(() => {
        answerTimer = null
        lastAnswerAt = Date.now()
        sayAgain()
      }, wait)
    }
  }

  return {
    heardTeammate(key, hello = false) {
      if (disposed) return
      const wasAlone = alone()
      teammates.delete(key)
      teammates.set(key, Date.now())
      if (teammates.size > TEAMMATES_HEARD_MAX) teammates.delete(teammates.keys().next().value as string)
      // No longer alone: a move waiting out the slow interval goes at the usual pace.
      if (wasAlone && sendTimer !== null) {
        clearTimeout(sendTimer)
        sendTimer = null
        flush()
      }
      if (hello) answer()
    },
    hello() {
      if (disposed) return
      helloDue = true
      // A move waiting out the slow pace of a tab alone carries the hello, and goes now.
      if (sendTimer !== null) clearTimeout(sendTimer)
      sendTimer = null
      sayAgain()
    },
    position(anchor) {
      if (disposed) return
      pending = { anchor, repeat: false }
      flush()
    },
    look(anchor) {
      const now = Date.now()
      if (disposed || now < quietUntil || now - lastLookAt < DASHBOARD_POINTER_LOOK_INTERVAL_MS) return false
      lastLookAt = now
      // In the same one-request queue as the rest: beside a position or a "left", the two could land in the
      // other order, and a look that lands after its "left" puts the arrow back.
      pendingLook = anchor
      // A move or a "left" waiting from before the look is older than it: the pointer is here now.
      if (pending !== null && !pending.repeat) pending = null
      flush()
      return true
    },
    leave(pageIsGoing = false) {
      if (disposed) return
      if (sendTimer !== null) clearTimeout(sendTimer)
      sendTimer = null
      // One request at a time, "left" included: sent beside a position still on its way, or with the next
      // position right behind it, the two could land in the other order and leave the wrong one standing.
      if (!pageIsGoing) {
        pending = { anchor: null, repeat: false }
        flush()
        return
      }
      // A page that is going cannot wait its turn.
      pending = pendingLook = null
      if (said === null) return
      said = null
      void post({ kind: 'position', tabId, anchor: null }, true)
    },
    dispose() {
      disposed = true
      pending = pendingLook = null
      teammates.clear()
      for (const timer of [sendTimer, keepaliveTimer, answerTimer]) if (timer !== null) clearTimeout(timer)
      sendTimer = keepaliveTimer = answerTimer = null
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
    // Readable where the app and the API share an origin; elsewhere (the desktop app) the fallback applies.
    const asked = Number(response.headers.get('Retry-After'))
    return Number.isFinite(asked) && asked > 0 ? Math.min(Math.max(asked * 1000, DASHBOARD_POINTER_BACKOFF_MS), REPORT_QUIET_MAX_MS) : DASHBOARD_POINTER_BACKOFF_MS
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
  const heardTeammate = useCallback((key: string, hello?: boolean) => sender.current?.heardTeammate(key, hello), [])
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
