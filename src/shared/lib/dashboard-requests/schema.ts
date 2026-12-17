import { z } from 'zod'
import { dashboardAnchorPointSchema, DASHBOARD_SELECTOR_MAX } from '@shared/lib/dashboard-inspect-schema'

/**
 * Work pinned to an element of a dashboard: the JSON kept in a
 * `dashboard_requests` row, the bodies its routes take, and the view they
 * return. Renderer-safe (no database import), so the routes and the dashboard
 * read one description of a request.
 */

/** How long a closed request, and the agent's mark on what it changed, stay on the dashboard. */
export const DASHBOARD_REQUEST_VISIBLE_AFTER_CLOSE_MS = 24 * 60 * 60 * 1000

export const DASHBOARD_REQUEST_BODY_MAX = 2000
export const DASHBOARD_REQUEST_DECLINE_REASON_MAX = 500
export const DASHBOARD_CHANGE_NOTE_MAX = 200

/**
 * How many requests one person may have waiting on one agent at a time. A
 * waiting request costs the Owner a notification and a decision, and a Viewer
 * needs no one's leave to raise one, so without a limit one person could bury
 * the Owner's inbox and every dashboard of the agent in pins.
 */
export const DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON = 10

/**
 * How long an approval may go without a session before the request waits
 * again. Starting the session takes seconds; an approval still without one
 * after this was cut off (the server stopped, or the write that attaches the
 * session failed) and nobody could otherwise decide, withdraw or close it.
 */
export const DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS = 5 * 60 * 1000

export const DASHBOARD_REQUEST_KINDS = ['request', 'comment', 'mark'] as const
export type DashboardRequestKind = (typeof DASHBOARD_REQUEST_KINDS)[number]

export const DASHBOARD_REQUEST_STATUSES = ['pending', 'approved', 'declined', 'withdrawn', 'done'] as const
export type DashboardRequestStatus = (typeof DASHBOARD_REQUEST_STATUSES)[number]

/**
 * One line of text. What describes an element arrives from the browser of
 * whoever pointed at it and is later written, as data, into the message that
 * asks the agent to work there: a line break in it could pass for a line of
 * that message. The inspector never produces one (it squashes whitespace).
 */
function singleLine(max: number) {
  return z.string().max(max).regex(/^[^\r\n\u2028\u2029]*$/, 'must be a single line')
}

/**
 * The only selectors the inspector's `selectorOf` writes: `body`, an id or a
 * `data-testid` of plain characters, then `tag:nth-child(n)` steps. A Viewer's
 * browser posts the selector and the Owner's card never shows it, so anything
 * else is refused rather than handed to the agent. Shape cannot rule out
 * words joined by `_` or `-` in a name; it rules out prose, and the message
 * labels what is left as data.
 */
const INSPECTOR_NAME = '[A-Za-z_][A-Za-z0-9_-]{0,99}'
const INSPECTOR_SELECTOR = new RegExp(`^(?:body|#${INSPECTOR_NAME}|\\[data-testid="${INSPECTOR_NAME}"\\])(?: > [A-Za-z][A-Za-z0-9._-]{0,39}:nth-child\\([0-9]{1,6}\\))*$`)
/**
 * A route is a URL's path, query and fragment, which a browser writes in
 * printable ASCII (the rest percent-encoded): no spaces, and no characters
 * that only look like one.
 */
const DASHBOARD_ROUTE_MAX = 2000
const ROUTE = /^\/[\x21-\x7E]*$/
/** How much of an element's text a card shows and the agent is given: the Owner approves what they saw. */
export const DASHBOARD_ANCHOR_LABEL_MAX = 40

/**
 * Where a request or comment points: an anchor (`dashboard-inspect-schema.ts`),
 * the dashboard's own route it was made on, and how the element read at the
 * time, which is what the agent and the card are told when the element itself
 * can no longer be found.
 */
export const dashboardRequestAnchorSchema = dashboardAnchorPointSchema.extend({
  selector: z.string().max(DASHBOARD_SELECTOR_MAX).regex(INSPECTOR_SELECTOR, 'must be a selector the dashboard wrote'),
  /** The dashboard's own route (`dashboardRoute`): an anchor is drawn only on the page it was made on. */
  route: z.string().max(DASHBOARD_ROUTE_MAX).regex(ROUTE, 'must be a path'),
  /** `div#total.card.wide`. Kept as a record of what was pointed at; free text from the page, so the agent is never given it and no card shows it. */
  tag: singleLine(300),
  /** The words the element was known by when it was pointed at: its own text, else its label, else the text around it. */
  text: singleLine(400),
})
export type DashboardRequestAnchor = z.infer<typeof dashboardRequestAnchorSchema>

/** What the agent says it changed. No route: the mark is drawn on whichever page has the element. */
export const dashboardChangeMarkSchema = z.object({
  selector: singleLine(DASHBOARD_SELECTOR_MAX).min(1),
  note: singleLine(DASHBOARD_CHANGE_NOTE_MAX).min(1),
  /** Epoch milliseconds. */
  at: z.number().int().nonnegative(),
})
export type DashboardChangeMark = z.infer<typeof dashboardChangeMarkSchema>

/** `POST …/requests` from someone who cannot instruct the agent: a request that waits for the Owner. */
export const raiseDashboardRequestBodySchema = z.object({
  anchor: dashboardRequestAnchorSchema,
  body: z.string().trim().min(1).max(DASHBOARD_REQUEST_BODY_MAX),
})

/**
 * `POST …/requests` from someone who can instruct the agent: where the comment
 * they just sent points, and the session it started. Their words are not
 * stored: they are that session's first message.
 */
export const recordDashboardCommentBodySchema = z.object({
  anchor: dashboardRequestAnchorSchema,
  sessionId: z.string().min(1).max(200),
})

export const decideDashboardRequestBodySchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve') }),
  z.object({ decision: z.literal('decline'), reason: z.string().trim().max(DASHBOARD_REQUEST_DECLINE_REASON_MAX).optional() }),
])
export type DashboardRequestDecision = z.infer<typeof decideDashboardRequestBodySchema>

/** The container's `dashboard-change-marked` event. Capped: any container holding a valid token controls this body. */
export const dashboardChangeMarkedEventSchema = z.object({
  dashboardSlug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).max(200),
  sessionId: z.string().min(1).max(200),
  selector: z.string().trim().pipe(singleLine(DASHBOARD_SELECTOR_MAX).min(1)),
  note: z.string().trim().pipe(singleLine(DASHBOARD_CHANGE_NOTE_MAX).min(1)),
})
export type DashboardChangeMarkedEvent = z.infer<typeof dashboardChangeMarkedEventSchema>

const personSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  email: z.string().optional(),
  image: z.string().nullable().optional(),
  avatarOverride: z.string().nullable().optional(),
  avatarColor: z.string().nullable().optional(),
})

/** One row as a dashboard shows it. */
export const dashboardRequestViewSchema = z.object({
  id: z.string(),
  kind: z.enum(DASHBOARD_REQUEST_KINDS),
  status: z.enum(DASHBOARD_REQUEST_STATUSES),
  anchor: dashboardRequestAnchorSchema.nullable(),
  /** A request's words; empty for a comment and a mark. */
  body: z.string(),
  /** Null when nobody asked (a mark) or the person has no account (local mode, or since removed). */
  requester: personSchema.nullable(),
  /** The caller raised it: theirs to withdraw while it waits. */
  mine: z.boolean(),
  decidedBy: personSchema.nullable(),
  declineReason: z.string().nullable(),
  sessionId: z.string().nullable(),
  changed: dashboardChangeMarkSchema.nullable(),
  /** Epoch milliseconds. */
  createdAt: z.number(),
  closedAt: z.number().nullable(),
})
export type DashboardRequestView = z.infer<typeof dashboardRequestViewSchema>

export const dashboardRequestListSchema = z.object({
  requests: z.array(dashboardRequestViewSchema),
  /** The caller may approve and decline: the agent's Owner. */
  canDecide: z.boolean(),
  /**
   * Epoch milliseconds: finished work that ended at or before this has already
   * been shown to the caller, on any device, and is not drawn for them again.
   */
  seenThrough: z.number().int().nonnegative(),
})

/** `POST …/requests/seen`: the caller has now been shown the finished work that ended at or before `through`. */
export const markDashboardWorkSeenBodySchema = z.object({ through: z.number().int().nonnegative() })
export type DashboardRequestList = z.infer<typeof dashboardRequestListSchema>

/** The feed hint that tells open dashboards to read their requests again. */
export const DASHBOARD_REQUESTS_CHANGED_EVENT = 'dashboard_requests_changed'
