/**
 * Teammates' cursors on a shared dashboard, and the "look here" press.
 *
 * A browser sends where its pointer is; the server publishes it to the others
 * who have the same dashboard open; each of them draws an arrow there. Nothing
 * is stored: a position is live data, gone once delivered.
 *
 * A position is an **anchor**, not a point of the screen: an element of the
 * dashboard page and a point inside its box. Two windows differ in size and
 * the page reflows, so the same x and y land on different content.
 *
 * Everything that crosses a boundary (the report a browser sends, the event
 * the server publishes and sends on) is validated here.
 */
import { z } from 'zod'
import { DASHBOARD_POINTER_INTERVAL_MS } from '@shared/lib/dashboard-inspect-schema'
import { dashboardAnchorSchema } from '@shared/lib/dashboard-work/schema'
import { personColorSchema } from '@shared/lib/person-color'

/** A moving pointer is reported at most this often: as often as the dashboard page says where it is. */
export const DASHBOARD_POINTER_SEND_INTERVAL_MS = DASHBOARD_POINTER_INTERVAL_MS
/**
 * A receiver forgets a cursor it has heard nothing of for this long. The
 * sender's connection on the server says a resting position again well inside
 * it, so this only ends a cursor whose server went away without saying so.
 */
export const DASHBOARD_POINTER_EXPIRY_MS = 50_000
/** A cursor that has not moved for this long is drawn faded. */
export const DASHBOARD_POINTER_IDLE_MS = 10_000
/**
 * Reports one connection may send per window: the send rate with room for a
 * "look". The browser already paces itself; past this the server drops the
 * frame and says nothing. Per connection, so a move costs no shared write: a
 * person with several tabs has this much on each, and still one arrow.
 */
export const DASHBOARD_POINTER_RATE_LIMIT = 150
export const DASHBOARD_POINTER_RATE_WINDOW_MS = 10_000
/** A person's "look here" presses are sent at most this often: one is a call for attention, a stream of them is noise. */
export const DASHBOARD_POINTER_LOOK_INTERVAL_MS = 1_000
/** A report is a selector and a few numbers; anything larger is not one. */
export const DASHBOARD_POINTER_BODY_MAX_BYTES = 4 * 1024

/**
 * Where a pointer is: an element of the page (`selector`), a point inside its
 * box as fractions of its width and height, and the dashboard's own page
 * (`route`, its URL past the mount). A receiver on another route does not
 * draw it: that element is not the same thing there.
 *
 * The shapes are a stored anchor's: a selector only as the injected inspector
 * writes one, a route only as a path in printable ASCII. Every member's
 * browser sends these and every other member's browser hands the selector to
 * the dashboard page, so nothing looser is published.
 */
export const dashboardPointerAnchorSchema = dashboardAnchorSchema.pick({ selector: true, fx: true, fy: true, route: true })
export type DashboardPointerAnchor = z.infer<typeof dashboardPointerAnchorSchema>

/** The same point of the same element on the same page: a position said again, not a move. */
export function sameDashboardPointerAnchor(a: DashboardPointerAnchor, b: DashboardPointerAnchor): boolean {
  return a.selector === b.selector && a.fx === b.fx && a.fy === b.fy && a.route === b.route
}

/**
 * Assigned by the server per connection. A person has one arrow, at the tab
 * that last said where their pointer is; the id tells that tab's "left" from
 * another tab's.
 */
const tabIdSchema = z.string().min(8).max(64)

/**
 * What a browser sends, with no reply. Who is posting comes from the session, never the body.
 * - `position`: the pointer is here now; `anchor: null` once when it leaves
 *   the dashboard, the tab is hidden or the page goes away.
 * - `look`: a deliberate "look here" at this spot.
 */
export const dashboardPointerReportSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('position'), anchor: dashboardPointerAnchorSchema.nullable() }),
  z.object({ kind: z.literal('look'), anchor: dashboardPointerAnchorSchema }),
])
export type DashboardPointerReport = z.infer<typeof dashboardPointerReportSchema>

/** What an arrow needs of its owner. No email and no picture: neither is drawn. */
const dashboardPointerSenderSchema = z.object({
  id: z.string().min(1),
  name: z.string().max(200),
  avatarColor: personColorSchema,
})
export type DashboardPointerSender = z.infer<typeof dashboardPointerSenderSchema>

/**
 * What the server publishes and each open dashboard receives: a report, with
 * who made it. `hello`: a connection has just started listening and asks the
 * others to say where they are, since nothing said before it listened is replayed.
 */
export const dashboardPointerEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('position'), sender: dashboardPointerSenderSchema, tabId: tabIdSchema, anchor: dashboardPointerAnchorSchema.nullable(), hello: z.literal(true).optional() }),
  z.object({ kind: z.literal('look'), sender: dashboardPointerSenderSchema, tabId: tabIdSchema, anchor: dashboardPointerAnchorSchema }),
])
export type DashboardPointerEvent = z.infer<typeof dashboardPointerEventSchema>

/** Arrows one viewer is sent at once. A dashboard is small, and more arrows than this hide it. */
export const MAX_DRAWN_CURSORS = 8
/** What the server sends a browser. `ready`: the connection listens and reports are taken from now on. */
export const pointerServerMessage = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ready') }),
  z.object({ kind: z.literal('ping') }),
  z.object({ kind: z.literal('batch'), events: z.array(dashboardPointerEventSchema).max(4 * MAX_DRAWN_CURSORS) }),
])
export type PointerServerMessage = z.infer<typeof pointerServerMessage>
