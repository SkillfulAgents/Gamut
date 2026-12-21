import { z } from 'zod'

/**
 * Dashboard inspection protocol: what the app asks of a dashboard frame when
 * the person leaves a comment on it.
 *
 * The inspector (`src/api/dashboard-inspector.ts`) is injected into every
 * proxied dashboard document ahead of its own scripts. From then on it keeps
 * the page's recent console output, uncaught errors and failed requests. The
 * host asks it for a snapshot (the page's URL, viewport, selection, the
 * element under the comment's pin, and that log) and gets one reply.
 *
 * It also offers the host the frame's right-click: once the host says it takes
 * comments, a right-click outside a text field (with no text selected, and
 * without Shift) is posted to the host, which shows its own menu there.
 *
 * It also finds elements again. Every description of an element carries a
 * `selector`; an **anchor** is that selector plus a point inside the element's
 * box, as two fractions. The host asks the frame where a list of anchors are
 * now (`locate`), and, once it says it draws at anchors, the frame says when
 * its layout moved so the host can ask again. This is how the app draws over
 * a dashboard it cannot read: in the desktop app the frame is another origin.
 *
 * It also says where the person's own pointer is, once the host says it shares
 * cursors (`pointer: true`): the anchor under the pointer as it moves, a press
 * held still (a "look here"), and, asked by the host, it scrolls an element
 * into view. A page whose host shares no cursors listens to no pointer.
 *
 * Every message crosses frames, so both sides check the sender's window and
 * the host validates each reply here. A frame that never answers (a dashboard
 * served before the inspector existed) is waited on for a moment, then the
 * comment goes without it.
 */

export const DASHBOARD_INSPECT_REQUEST_TYPE = 'gamut:dashboard-inspect-request'
export const DASHBOARD_INSPECT_RESULT_TYPE = 'gamut:dashboard-inspect-result'
export const DASHBOARD_HOST_FEATURES_TYPE = 'gamut:dashboard-host-features'
export const DASHBOARD_CONTEXT_MENU_TYPE = 'gamut:dashboard-context-menu'
export const DASHBOARD_LOCATE_REQUEST_TYPE = 'gamut:dashboard-locate-request'
export const DASHBOARD_LOCATE_RESULT_TYPE = 'gamut:dashboard-locate-result'
export const DASHBOARD_LAYOUT_CHANGED_TYPE = 'gamut:dashboard-layout-changed'
export const DASHBOARD_POINTER_DOWN_TYPE = 'gamut:dashboard-pointer-down'
export const DASHBOARD_POINTER_TYPE = 'gamut:dashboard-pointer'
export const DASHBOARD_LOOK_TYPE = 'gamut:dashboard-look'
export const DASHBOARD_SCROLL_TO_TYPE = 'gamut:dashboard-scroll-to'

/** Characters of a selector. A deeper element gets none, and so no anchor. */
export const DASHBOARD_SELECTOR_MAX = 600
/** Anchors one locate request may name. */
export const DASHBOARD_LOCATE_MAX = 100
/** The frame says "layout changed" at most this often, in milliseconds. */
export const DASHBOARD_LAYOUT_CHANGED_INTERVAL_MS = 100
/** The frame says where the pointer is at most this often, in milliseconds. The last move is always said. */
export const DASHBOARD_POINTER_INTERVAL_MS = 200
/** A press held this long without moving is a "look here". */
export const DASHBOARD_LOOK_HOLD_MS = 400
/** How far a held press may drift and still count, in CSS pixels. */
export const DASHBOARD_LOOK_HOLD_SLOP_PX = 4

/** Entries the frame keeps; older ones fall off. */
export const DASHBOARD_LOG_CAPACITY = 200
/** Characters kept of one entry. */
export const DASHBOARD_LOG_ENTRY_MAX = 1000

export const dashboardLogEntrySchema = z.object({
  /** `network` is a request that failed or answered 4xx/5xx; `resource` an asset that failed to load. */
  level: z.enum(['log', 'info', 'warn', 'error', 'debug', 'network', 'resource']),
  /** Epoch milliseconds. */
  at: z.number(),
  text: z.string().max(DASHBOARD_LOG_ENTRY_MAX + 1),
})
export type DashboardLogEntry = z.infer<typeof dashboardLogEntrySchema>

export const dashboardElementSchema = z.object({
  /** `div#total.card.wide` */
  tag: z.string().max(300),
  /** Up to five ancestors down to the element, `main > section.grid > div.card`. */
  path: z.string().max(1000),
  /** The element's own visible text, trimmed and capped. */
  text: z.string().max(400),
  /** The text of the nearest ancestor with a sentence's worth, for a bare number or an icon. */
  context: z.string().max(600).optional(),
  role: z.string().max(100).optional(),
  label: z.string().max(300).optional(),
  /**
   * A CSS selector that finds this element again: from the nearest ancestor
   * with a usable id or `data-testid` (or `body`), down `:nth-child` steps.
   * Absent from a page served before selectors existed, and for an element too
   * deep to name within {@link DASHBOARD_SELECTOR_MAX}.
   */
  selector: z.string().min(1).max(DASHBOARD_SELECTOR_MAX).optional(),
  /** In the frame's CSS pixels. */
  rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
})
export type DashboardElement = z.infer<typeof dashboardElementSchema>

export const dashboardSnapshotSchema = z.object({
  url: z.string().max(4000),
  /** The dashboard's mount, as the runtime reports it: `/api/agents/a/artifacts/d/`. */
  basePath: z.string().max(1000).optional(),
  title: z.string().max(500),
  viewport: z.object({ width: z.number(), height: z.number() }),
  scroll: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  devicePixelRatio: z.number(),
  selection: z.string().max(2000),
  element: dashboardElementSchema.nullable(),
  logs: z.array(dashboardLogEntrySchema).max(DASHBOARD_LOG_CAPACITY),
  /** Entries that fell off the front since the page loaded. */
  droppedLogs: z.number(),
  /** Entries per level since the page loaded, dropped ones included. */
  counts: z.record(z.string(), z.number()).optional(),
})
export type DashboardSnapshot = z.infer<typeof dashboardSnapshotSchema>

export const dashboardInspectResultSchema = z.object({
  type: z.literal(DASHBOARD_INSPECT_RESULT_TYPE),
  id: z.string().min(1).max(128),
  snapshot: dashboardSnapshotSchema,
})

export const dashboardContextMenuSchema = z.object({
  type: z.literal(DASHBOARD_CONTEXT_MENU_TYPE),
  /** In the frame's CSS pixels. */
  x: z.number(),
  y: z.number(),
})

const fraction = z.number().min(0).max(1)

/**
 * A position on a dashboard page that survives a different window size: an
 * element and a point inside its box, as fractions of the box's width and
 * height. A point of the screen would not do: two windows differ in size and
 * the page reflows.
 */
export const dashboardAnchorPointSchema = z.object({
  selector: z.string().min(1).max(DASHBOARD_SELECTOR_MAX),
  fx: fraction,
  fy: fraction,
})

/** One anchor of a locate request; `key` is the asker's own name for it. */
export const dashboardLocateItemSchema = dashboardAnchorPointSchema.extend({ key: z.string().min(1).max(128) })
export type DashboardLocateItem = z.infer<typeof dashboardLocateItemSchema>

export const dashboardLocatedSchema = z.object({
  key: z.string().min(1).max(128),
  /** The element's box, in the frame's CSS pixels. */
  rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  /** The anchor's point is inside the frame's viewport. False: scrolled out of view. */
  inView: z.boolean(),
})
export type DashboardLocated = z.infer<typeof dashboardLocatedSchema>

/** The frame's answer: one entry per anchor it found. An anchor it did not find has none. */
export const dashboardLocateResultSchema = z.object({
  type: z.literal(DASHBOARD_LOCATE_RESULT_TYPE),
  id: z.string().min(1).max(128),
  /** The page the boxes are on, so an anchor of another page is not drawn on this one. */
  url: z.string().max(4000),
  basePath: z.string().max(1000).optional(),
  located: z.array(dashboardLocatedSchema).max(DASHBOARD_LOCATE_MAX),
})

export const dashboardLayoutChangedSchema = z.object({ type: z.literal(DASHBOARD_LAYOUT_CHANGED_TYPE) })

/**
 * Someone pressed inside the dashboard. The app cannot see that itself (the
 * frame is another document, and in the desktop app another origin), and a
 * card it has open over the dashboard closes on a press anywhere else. It says
 * only that it happened: where, and on what, stays the page's business.
 */
export const dashboardPointerDownSchema = z.object({ type: z.literal(DASHBOARD_POINTER_DOWN_TYPE) })

/** What the pointer is over, and which page of the dashboard that is. */
const dashboardPointedSchema = z.object({
  anchor: dashboardAnchorPointSchema,
  /** As in a locate result: the route is `dashboardRoute(url, basePath)`. */
  url: z.string().max(4000),
  basePath: z.string().max(1000).optional(),
})

/**
 * Where the person's pointer is on the page, to a host that shares cursors.
 * `at: null`: it left the page, or is over nothing the page can name. `x` and
 * `y` are the pointer itself in the frame's CSS pixels, which the host compares
 * with what it has drawn there (a teammate's arrow under your pointer).
 */
export const dashboardPointerSchema = z.object({
  type: z.literal(DASHBOARD_POINTER_TYPE),
  at: dashboardPointedSchema.extend({ x: z.number(), y: z.number() }).nullable(),
})
export type DashboardPointerMessage = z.infer<typeof dashboardPointerSchema>

/** A press held still on the page: a deliberate "look here". The click that ends the press is still the page's. */
export const dashboardLookSchema = dashboardPointedSchema.extend({ type: z.literal(DASHBOARD_LOOK_TYPE) })
export type DashboardLookMessage = z.infer<typeof dashboardLookSchema>

/** Where every dashboard is served, whatever the app puts in front of it. The runtime finds its mount by the same marker. */
const DASHBOARD_MOUNT = /\/api\/agents\/[^/]+\/artifacts\/[^/]+(?=\/|$)/

/**
 * The dashboard's own route: the URL past its mount. Two windows on the same
 * route show the same page.
 *
 * Never more of the path than that. What comes before the mount can be one
 * viewer's credential for the frame (a pass, `/api/d/<pass>/…`), and a route is
 * stored, shown to other people and written to the agent. So when the page
 * reports no mount, or one its URL is not under, the mount is found in the URL
 * itself, and a URL with none is the root.
 */
export function dashboardRoute(url: string, basePath?: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return '/'
  }
  const path = parsed.pathname
  let own = '/'
  if (basePath && path.startsWith(basePath)) own = `/${path.slice(basePath.length)}`
  else if (!basePath || `${path}/` !== basePath) {
    const mount = DASHBOARD_MOUNT.exec(path)
    if (mount) own = path.slice(mount.index + mount[0].length) || '/'
  }
  return `${own}${parsed.search}${parsed.hash}`
}
