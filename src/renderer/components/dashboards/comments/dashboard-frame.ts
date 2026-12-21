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
  DASHBOARD_LOOK_TYPE,
  DASHBOARD_POINTER_TYPE,
  DASHBOARD_SCROLL_TO_TYPE,
  dashboardContextMenuSchema,
  dashboardInspectResultSchema,
  dashboardLayoutChangedSchema,
  dashboardPointerDownSchema,
  dashboardLocateResultSchema,
  dashboardLookSchema,
  dashboardPointerSchema,
  dashboardRoute,
  type DashboardLocateItem,
  type DashboardLocated,
  type DashboardLookMessage,
  type DashboardPointerMessage,
  type DashboardSnapshot,
} from '@shared/lib/dashboard-inspect-schema'
import { postToDashboardFrame } from '../post-to-dashboard-frame'

/**
 * The app's half of the dashboard inspection protocol
 * (`@shared/lib/dashboard-inspect-schema`): ask the frame for a snapshot, tell
 * it what the app does (takes comments, draws at anchors, shares cursors),
 * hear its right-clicks and the person's pointer, and ask where anchors are now.
 */

/** What the app tells a dashboard page it does with it. */
interface DashboardHostFeatures {
  /** It takes comments: the page offers its right-click. */
  comments: boolean
  /** It draws at anchors: the page says when its layout moved. */
  anchors: boolean
  /** It shares cursors: the page says where the person's pointer is, and when a press is held still. */
  pointer: boolean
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
  const { comments, anchors, pointer } = features
  const latest = useRef({ comments, anchors, pointer, onContextMenu })
  useEffect(() => { latest.current = { comments, anchors, pointer, onContextMenu } })

  const announce = () => {
    const { comments, anchors, pointer } = latest.current
    postToDashboardFrame(frameRef.current, { type: DASHBOARD_HOST_FEATURES_TYPE, comments, anchors, pointer })
  }

  // A change after load (permissions arriving, the first thing to draw) reaches the frame too.
  useEffect(() => {
    postToDashboardFrame(frameRef.current, { type: DASHBOARD_HOST_FEATURES_TYPE, comments, anchors, pointer })
  }, [comments, anchors, pointer, frameRef])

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
export interface DashboardAnchorBoxes<Item extends DashboardLocateItem = DashboardLocateItem> {
  /** The dashboard's own route (`dashboardRoute`). Null until the frame has answered. */
  route: string | null
  /** By the asker's key. An anchor the page does not have is absent. */
  boxes: ReadonlyMap<string, DashboardLocated>
  /**
   * The anchors `boxes` answers, as the asker gave them. A list that has
   * changed since is still waiting for its own answer, so a point inside a box
   * is worked out from these and not from the newer list.
   */
  anchors: readonly Item[]
}

/** Locate requests this window has made, for their ids. */
let locateRequests = 0

const NO_BOXES: DashboardAnchorBoxes<never> = { route: null, boxes: new Map(), anchors: [] }

/** Nothing a caller draws from moved: the same page, the same list asked about, the same anchors found, each box and its in-view flag as before. */
function sameAnchorBoxes(before: DashboardAnchorBoxes, now: DashboardAnchorBoxes): boolean {
  // A new list is a new answer even when every box is where it was: a point can move inside its element.
  if (before.anchors !== now.anchors || before.route !== now.route || before.boxes.size !== now.boxes.size) return false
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
 * The returned object is the same one until the list changes or an answer differs from it.
 */
export function useDashboardAnchorBoxes<Item extends DashboardLocateItem>(
  frameRef: RefObject<HTMLIFrameElement | null>,
  anchors: readonly Item[],
  frameLoads: number,
): DashboardAnchorBoxes<Item> {
  const [state, setState] = useState<DashboardAnchorBoxes<Item>>(NO_BOXES)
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
    const ask = () => {
      // Unique in this window, not only in this hook: two layers ask the same frame, and each hears the other's answers.
      asked = `locate-${++locateRequests}`
      // Only the protocol's own fields: an asker may keep more on an item than the page is asked about.
      const anchors = items.map(({ key, selector, fx, fy }) => ({ key, selector, fx, fy }))
      postToDashboardFrame(frameRef.current, { type: DASHBOARD_LOCATE_REQUEST_TYPE, id: asked, anchors })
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
      const answered: DashboardAnchorBoxes<Item> = {
        route: dashboardRoute(parsed.data.url, parsed.data.basePath),
        boxes: new Map(parsed.data.located.map((located) => [located.key, located])),
        anchors: items,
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

/** What the page says of the person's own pointer, to an app that shares cursors. */
export interface DashboardFramePointerListeners {
  /** Where it is now (at most ten a second), or `at: null`: it left the page. */
  onPointer?: (pointer: DashboardPointerMessage) => void
  /** A press held still: a deliberate "look here". */
  onLook?: (look: DashboardLookMessage) => void
}

/**
 * Hears the person's own pointer on the dashboard page, while `watching`. The
 * page says it (`gamut:dashboard-pointer`, `gamut:dashboard-look`) only after
 * the host-features message said `pointer: true`; a page with no inspector
 * never does. What arrives is the page's word: it is validated here, and its
 * anchor again before it is sent to anyone.
 */
export function useDashboardFramePointer(
  frameRef: RefObject<HTMLIFrameElement | null>,
  watching: boolean,
  listeners: DashboardFramePointerListeners,
): void {
  const latest = useRef(listeners)
  latest.current = listeners
  useEffect(() => {
    if (!watching) return
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      // The window, not the origin: every dashboard shares the API's.
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null) return
      const type = (data as { type?: unknown }).type
      if (type === DASHBOARD_POINTER_TYPE) {
        const parsed = dashboardPointerSchema.safeParse(data)
        if (parsed.success) latest.current.onPointer?.(parsed.data)
      } else if (type === DASHBOARD_LOOK_TYPE) {
        const parsed = dashboardLookSchema.safeParse(data)
        if (parsed.success) latest.current.onLook?.(parsed.data)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [frameRef, watching])
}

/** Asks the page to bring an element into view. Nothing is answered: one it does not have stays where it is. */
export function scrollDashboardTo(frame: HTMLIFrameElement | null, selector: string): void {
  postToDashboardFrame(frame, { type: DASHBOARD_SCROLL_TO_TYPE, selector })
}
