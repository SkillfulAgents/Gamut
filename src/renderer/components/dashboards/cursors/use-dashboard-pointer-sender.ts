/**
 * Tells the server where this tab's pointer is on a dashboard.
 *
 * A position is a hint with a short life: the latest one wins, a lost one is
 * replaced by the next, and nothing is acknowledged, retried or shown to the person.
 */
import { useEffect, type RefObject } from 'react'
import {
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_SEND_INTERVAL_MS,
  dashboardPointerAnchorSchema,
  type DashboardPointerAnchor,
  type DashboardPointerReport,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import { dashboardRoute, type DashboardPointerMessage } from '@shared/lib/dashboard-inspect-schema'
import { useDashboardFramePointer } from '../comments/dashboard-frame'

/** Hands one report to the connection. Nothing comes back: a report that is lost is replaced by the next. */
export type SendPointerReport = (report: DashboardPointerReport) => void

export interface DashboardPointerSender {
  /** The pointer is here now. */
  position: (anchor: DashboardPointerAnchor) => void
  /** A deliberate "look here". False when it is not sent: one came just before it. */
  look: (anchor: DashboardPointerAnchor) => boolean
  /** The pointer left the dashboard, or the page that said where it was is gone. */
  leave: () => void
  dispose: () => void
}

function sameAnchor(a: DashboardPointerAnchor | null, b: DashboardPointerAnchor | null): boolean {
  if (a === null || b === null) return a === b
  return a.selector === b.selector && a.fx === b.fx && a.fy === b.fy && a.route === b.route
}

/**
 * The sending rules, apart from React so they can be tested with fake timers:
 * - the latest position wins, at most one per `DASHBOARD_POINTER_SEND_INTERVAL_MS`,
 *   and none for a pointer that has not moved (the server says a resting one again);
 * - "left" is said at once, and only if a position was said before it;
 * - a "look" is said at once, at most every `DASHBOARD_POINTER_LOOK_INTERVAL_MS`:
 *   the page says when one happened, and a page is not trusted to say it rarely.
 */
export function createDashboardPointerSender(send: SendPointerReport): DashboardPointerSender {
  /** What was last sent: null is "no cursor". */
  let said: DashboardPointerAnchor | null = null
  /** The position waiting for the interval to pass. */
  let pending: DashboardPointerAnchor | null = null
  let lastSentAt = -Infinity
  let lastLookAt = -Infinity
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const drop = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    pending = null
  }

  const flush = () => {
    if (pending === null || timer !== null) return
    const wait = lastSentAt + DASHBOARD_POINTER_SEND_INTERVAL_MS - Date.now()
    if (wait > 0) {
      timer = setTimeout(() => { timer = null; flush() }, wait)
      return
    }
    const anchor = pending
    pending = null
    if (sameAnchor(anchor, said)) return
    said = anchor
    lastSentAt = Date.now()
    send({ kind: 'position', anchor })
  }

  return {
    position(anchor) {
      if (disposed) return
      pending = anchor
      flush()
    },
    look(anchor) {
      const now = Date.now()
      if (disposed || now - lastLookAt < DASHBOARD_POINTER_LOOK_INTERVAL_MS) return false
      lastLookAt = now
      // A move waiting from before the look is older than it. A look is also where the pointer is.
      drop()
      said = anchor
      lastSentAt = now
      send({ kind: 'look', anchor })
      return true
    },
    leave() {
      if (disposed) return
      drop()
      if (said === null) return
      said = null
      send({ kind: 'position', anchor: null })
    },
    dispose() {
      disposed = true
      drop()
    },
  }
}

/**
 * What the page said the pointer is over, as an anchor that may be sent to
 * teammates. Null for one the page should not have written (the shapes are a
 * stored anchor's, `dashboardPointerAnchorSchema`): the page's word is checked
 * here as it will be on the server, so a page cannot make this tab post junk.
 */
export function pointedAnchor(pointed: Pick<NonNullable<DashboardPointerMessage['at']>, 'anchor' | 'url' | 'basePath'>): DashboardPointerAnchor | null {
  const parsed = dashboardPointerAnchorSchema.safeParse({ ...pointed.anchor, route: dashboardRoute(pointed.url, pointed.basePath) })
  return parsed.success ? parsed.data : null
}

/** An unloaded document can no longer tell us when its pointer leaves. */
export function useDashboardPointerSender({ frameRef, frameLoads, frameReady, sender, onLook }: {
  frameRef: RefObject<HTMLIFrameElement | null>
  frameLoads: number
  frameReady: boolean
  sender: RefObject<DashboardPointerSender | null>
  onLook: () => void
}) {
  // The page that said where the pointer was is going or gone, and it cannot say so itself.
  // Not when the new page becomes ready: by then it may already have said where the pointer is.
  useEffect(() => { sender.current?.leave() }, [frameLoads, sender])
  useEffect(() => { if (!frameReady) sender.current?.leave() }, [frameReady, sender])

  useDashboardFramePointer(frameRef, frameReady, {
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
}
