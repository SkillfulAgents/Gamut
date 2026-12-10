/**
 * Teammates' cursors on a shared dashboard, and the "look here" press.
 *
 * A browser posts where its pointer is; the server publishes it to the others
 * who have the same dashboard open; each of them draws an arrow there. Nothing
 * is stored: a position is live data, gone once delivered.
 *
 * A position is an **anchor**, not a point of the screen: an element of the
 * dashboard page and a point inside its box. Two windows differ in size and
 * the page reflows, so the same x and y land on different content.
 *
 * Everything that crosses a boundary (the report a browser posts, the event
 * the server publishes and streams) is validated here.
 */
import { z } from 'zod'
import { DASHBOARD_POINTER_INTERVAL_MS } from '@shared/lib/dashboard-inspect-schema'
import { dashboardRequestAnchorSchema } from '@shared/lib/dashboard-requests/schema'
import { personColorSchema } from '@shared/lib/person-color'

/** A moving pointer is reported at most this often: as often as the dashboard page says where it is. */
export const DASHBOARD_POINTER_SEND_INTERVAL_MS = DASHBOARD_POINTER_INTERVAL_MS
/**
 * A pointer that rests on the dashboard repeats its last position this often.
 * The server keeps nothing, so this is how someone who opens the dashboard
 * later learns of a cursor that is not moving, and how a receiver tells a
 * resting cursor from one whose tab went away without saying so. A tab with
 * no pointer on the dashboard says so ("no cursor") as often: that is how the
 * others know someone is there to see theirs.
 */
export const DASHBOARD_POINTER_KEEPALIVE_MS = 20_000
/** A receiver forgets a cursor it has heard nothing of for this long: two keepalives and a margin. */
export const DASHBOARD_POINTER_EXPIRY_MS = 50_000
/** A cursor that has not moved for this long is drawn faded. */
export const DASHBOARD_POINTER_IDLE_MS = 10_000
/** Reports one person may post to one agent's dashboards per window: the send rate with room for a "look" and a retry. */
export const DASHBOARD_POINTER_RATE_LIMIT = 150
export const DASHBOARD_POINTER_RATE_WINDOW_MS = 10_000
/**
 * While a tab has heard no teammate on the dashboard, its moving pointer is
 * reported only this often: nobody is there to see it glide. Hearing anyone
 * brings it back to `DASHBOARD_POINTER_SEND_INTERVAL_MS` at once.
 */
export const DASHBOARD_POINTER_ALONE_INTERVAL_MS = 5_000
/** A tab answers the others' hellos at most this often: how often they say hello is their browser's choice. */
export const DASHBOARD_POINTER_ANSWER_INTERVAL_MS = 1_000
/** A person's "look here" presses are sent at most this often: one is a call for attention, a stream of them is noise. */
export const DASHBOARD_POINTER_LOOK_INTERVAL_MS = 1_000
/** After a report the server refused or could not take, nothing is sent for this long (or for as long as it asks). */
export const DASHBOARD_POINTER_BACKOFF_MS = 5_000
/** Cursors one person may have on a dashboard (one per tab). Past it their least recently heard one goes. */
export const DASHBOARD_POINTER_MAX_PER_PERSON = 3
/** A report is a selector and a few numbers; anything larger is not one. */
export const DASHBOARD_POINTER_BODY_MAX_BYTES = 4 * 1024

/**
 * Where a pointer is: an element of the page (`selector`), a point inside its
 * box as fractions of its width and height, and the dashboard's own page
 * (`route`, its URL past the mount). A receiver on another route does not
 * draw it: that element is not the same thing there.
 *
 * The shapes are a change request's: a selector only as the injected inspector
 * writes one, a route only as a path in printable ASCII. Every member's
 * browser posts these and every other member's browser hands the selector to
 * the dashboard page, so nothing looser is published.
 */
export const dashboardPointerAnchorSchema = dashboardRequestAnchorSchema.pick({ selector: true, fx: true, fy: true, route: true })
export type DashboardPointerAnchor = z.infer<typeof dashboardPointerAnchorSchema>

/** Random per tab, so one person's two tabs are two cursors and closing one leaves the other. */
const tabIdSchema = z.string().min(8).max(64)

/**
 * What a browser posts. Who is posting comes from the session, never the body.
 * - `position`: the pointer is here now; `anchor: null` once when it leaves
 *   the dashboard, the tab is hidden or the page goes away.
 *   `hello`: this tab has just started listening and asks the others to say
 *   where they are, since nothing said before it listened is replayed.
 * - `look`: a deliberate "look here" at this spot.
 */
export const dashboardPointerReportSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('position'), tabId: tabIdSchema, anchor: dashboardPointerAnchorSchema.nullable(), hello: z.literal(true).optional() }),
  z.object({ kind: z.literal('look'), tabId: tabIdSchema, anchor: dashboardPointerAnchorSchema }),
])
export type DashboardPointerReport = z.infer<typeof dashboardPointerReportSchema>

/** What an arrow needs of its owner. No email and no picture: neither is drawn. */
export const dashboardPointerSenderSchema = z.object({
  id: z.string().min(1),
  name: z.string().max(200),
  avatarColor: personColorSchema,
})
export type DashboardPointerSender = z.infer<typeof dashboardPointerSenderSchema>

/** What the server publishes and each open dashboard receives: a report, with who made it. */
export const dashboardPointerEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('position'), sender: dashboardPointerSenderSchema, tabId: tabIdSchema, anchor: dashboardPointerAnchorSchema.nullable(), hello: z.literal(true).optional() }),
  z.object({ kind: z.literal('look'), sender: dashboardPointerSenderSchema, tabId: tabIdSchema, anchor: dashboardPointerAnchorSchema }),
])
export type DashboardPointerEvent = z.infer<typeof dashboardPointerEventSchema>

/** The name of the stream's one data event. */
export const DASHBOARD_POINTER_STREAM_EVENT = 'pointer'

/** One cursor: a person's tab. */
export function dashboardPointerKey(event: Pick<DashboardPointerEvent, 'sender' | 'tabId'>): string {
  return `${event.sender.id}:${event.tabId}`
}
