import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  DASHBOARD_HOST_FEATURES_TYPE,
  DASHBOARD_INSPECT_REQUEST_TYPE,
  DASHBOARD_INSPECT_RESULT_TYPE,
  DASHBOARD_CONTEXT_MENU_TYPE,
  DASHBOARD_LAYOUT_CHANGED_TYPE,
  DASHBOARD_LOCATE_MAX,
  DASHBOARD_LOCATE_REQUEST_TYPE,
  DASHBOARD_LOCATE_RESULT_TYPE,
  dashboardContextMenuSchema,
  dashboardInspectResultSchema,
  dashboardLayoutChangedSchema,
  dashboardPointerDownSchema,
  dashboardLocateResultSchema,
  dashboardRoute,
  type DashboardLocateItem,
  type DashboardLocated,
  type DashboardSnapshot,
} from '@shared/lib/dashboard-inspect-schema'
import { postToDashboardFrame } from '../post-to-dashboard-frame'

/**
 * The app's half of the dashboard inspection protocol
 * (`@shared/lib/dashboard-inspect-schema`): ask the frame for a snapshot, tell
 * it what the app does (takes comments, draws at anchors), hear its
 * right-clicks, and ask where anchors are now.
 */

/** What the app tells a dashboard page it does with it. */
interface DashboardHostFeatures {
  /** It takes comments: the page offers its right-click. */
  comments: boolean
  /** It draws at anchors: the page says when its layout moved. */
  anchors: boolean
}

/** A dashboard that answers at all answers at once; one that doesn't never will. */
const INSPECT_TIMEOUT_MS = 1_000

/**
 * What the dashboard page says about itself now: its URL, viewport, selection,
 * console, and the element under `point` (frame CSS pixels). Null when it
 * doesn't answer in time.
 */
export function inspectDashboard(
  frame: HTMLIFrameElement | null,
  point?: { x: number; y: number },
  timeoutMs = INSPECT_TIMEOUT_MS,
): Promise<DashboardSnapshot | null> {
  return new Promise((resolve) => {
    const source = frame?.contentWindow
    if (!source) return resolve(null)
    const id = `inspect-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const finish = (snapshot: DashboardSnapshot | null) => {
      window.removeEventListener('message', onMessage)
      clearTimeout(timer)
      resolve(snapshot)
    }
    const onMessage = (event: MessageEvent) => {
      // The window, not the origin: every dashboard shares the API's.
      if (event.source !== source) return
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null || (data as { type?: unknown }).type !== DASHBOARD_INSPECT_RESULT_TYPE) return
      if ((data as { id?: unknown }).id !== id) return
      const parsed = dashboardInspectResultSchema.safeParse(data)
      finish(parsed.success ? parsed.data.snapshot : null)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    window.addEventListener('message', onMessage)
    const request = point
      ? { type: DASHBOARD_INSPECT_REQUEST_TYPE, id, point: { x: point.x, y: point.y } }
      : { type: DASHBOARD_INSPECT_REQUEST_TYPE, id }
    if (!postToDashboardFrame(frame, request)) finish(null)
  })
}

/**
 * Tells the frame, on each load, what the app does with it, and hands each
 * right-click it posts back to `onContextMenu` in frame CSS pixels.
 */
export function useDashboardFrameComments(
  frameRef: RefObject<HTMLIFrameElement | null>,
  features: DashboardHostFeatures,
  onContextMenu: (x: number, y: number) => void,
): { announce: () => void } {
  const { comments, anchors } = features
  const latest = useRef({ comments, anchors, onContextMenu })
  useEffect(() => { latest.current = { comments, anchors, onContextMenu } })

  const announce = () => {
    postToDashboardFrame(frameRef.current, { type: DASHBOARD_HOST_FEATURES_TYPE, comments: latest.current.comments, anchors: latest.current.anchors })
  }

  // A change after load (permissions arriving, the first thing to draw) reaches the frame too.
  useEffect(() => {
    postToDashboardFrame(frameRef.current, { type: DASHBOARD_HOST_FEATURES_TYPE, comments, anchors })
  }, [comments, anchors, frameRef])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      if (!frame?.contentWindow || event.source !== frame.contentWindow || !latest.current.comments) return
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null || (data as { type?: unknown }).type !== DASHBOARD_CONTEXT_MENU_TYPE) return
      const parsed = dashboardContextMenuSchema.safeParse(data)
      if (parsed.success) latest.current.onContextMenu(parsed.data.x, parsed.data.y)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [frameRef])

  return { announce }
}

/** Where the frame says the app's anchors are now, and which of the dashboard's pages it is showing. */
export interface DashboardAnchorBoxes {
  /** The dashboard's own route (`dashboardRoute`). Null until the frame has answered. */
  route: string | null
  /** By the asker's key. An anchor the page does not have is absent. */
  boxes: ReadonlyMap<string, DashboardLocated>
}

const NO_BOXES: DashboardAnchorBoxes = { route: null, boxes: new Map() }

/** Nothing a caller draws from moved: the same page, the same anchors found, each box and its in-view flag as before. */
function sameAnchorBoxes(before: DashboardAnchorBoxes, now: DashboardAnchorBoxes): boolean {
  if (before.route !== now.route || before.boxes.size !== now.boxes.size) return false
  for (const [key, { rect, inView }] of now.boxes) {
    const was = before.boxes.get(key)
    if (!was || was.inView !== inView) return false
    if (was.rect.x !== rect.x || was.rect.y !== rect.y || was.rect.width !== rect.width || was.rect.height !== rect.height) return false
  }
  return true
}

/**
 * Where a list of anchors is in the frame, kept current: asked on mount, when
 * the list changes, when the frame loads a document (`frameLoads` changes) and
 * each time the page says its layout moved. The app cannot look itself: in the
 * desktop app the frame is another origin. A page that never answers (served
 * before the inspector could locate) leaves the map empty, and nothing is drawn.
 * The returned object is the same one until an answer differs from it.
 */
export function useDashboardAnchorBoxes(
  frameRef: RefObject<HTMLIFrameElement | null>,
  anchors: readonly DashboardLocateItem[],
  frameLoads: number,
): DashboardAnchorBoxes {
  const [state, setState] = useState<DashboardAnchorBoxes>(NO_BOXES)
  // The caller builds a new array on every render: the effect follows the
  // list's value (the key) and reads the list itself from here.
  const listed = anchors.slice(0, DASHBOARD_LOCATE_MAX)
  const anchorsKey = JSON.stringify(listed)
  const latest = useRef(listed)
  latest.current = listed

  useEffect(() => {
    const items = latest.current
    if (items.length === 0) {
      setState(NO_BOXES)
      return
    }
    // Only the newest question's answer is drawn: an older one describes a layout that has moved since.
    let asked = ''
    let count = 0
    const ask = () => {
      asked = `locate-${Date.now()}-${++count}`
      postToDashboardFrame(frameRef.current, { type: DASHBOARD_LOCATE_REQUEST_TYPE, id: asked, anchors: items })
    }
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      // The window, not the origin: every dashboard shares the API's.
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null) return
      const type = (data as { type?: unknown }).type
      if (type === DASHBOARD_LAYOUT_CHANGED_TYPE) {
        if (dashboardLayoutChangedSchema.safeParse(data).success) ask()
        return
      }
      if (type !== DASHBOARD_LOCATE_RESULT_TYPE) return
      const parsed = dashboardLocateResultSchema.safeParse(data)
      if (!parsed.success || parsed.data.id !== asked) return
      const answered: DashboardAnchorBoxes = {
        route: dashboardRoute(parsed.data.url, parsed.data.basePath),
        boxes: new Map(parsed.data.located.map((located) => [located.key, located])),
      }
      // A page can say its layout moved ten times a second (an animation that touches the DOM)
      // while nothing drawn here moved. The same answer keeps the same state, so nobody re-renders.
      setState((shown) => (sameAnchorBoxes(shown, answered) ? shown : answered))
    }
    window.addEventListener('message', onMessage)
    ask()
    return () => window.removeEventListener('message', onMessage)
  }, [frameRef, anchorsKey, frameLoads])

  return state
}

/**
 * Calls `onPointerDown` when someone presses inside the frame, while `watching`.
 * The page says so (`gamut:dashboard-pointer-down`) to an app that draws at
 * anchors; a page with no inspector never does, and then nothing is heard.
 */
export function useDashboardFramePointerDown(
  frameRef: RefObject<HTMLIFrameElement | null>,
  watching: boolean,
  onPointerDown: () => void,
): void {
  const latest = useRef(onPointerDown)
  latest.current = onPointerDown
  useEffect(() => {
    if (!watching) return
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      // The window, not the origin: every dashboard shares the API's.
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return
      if (dashboardPointerDownSchema.safeParse(event.data).success) latest.current()
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [frameRef, watching])
}
