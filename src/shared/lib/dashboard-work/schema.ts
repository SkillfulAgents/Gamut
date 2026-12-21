import { z } from 'zod'
import { dashboardAnchorPointSchema, DASHBOARD_SELECTOR_MAX } from '@shared/lib/dashboard-inspect-schema'

/**
 * Work pinned to an element of a dashboard: the JSON kept in a
 * `dashboard_work` row, the bodies its routes take, and the view they
 * return. Renderer-safe (no database import), so the routes and the dashboard
 * read one description of a row.
 */

/**
 * How long the list keeps a row after it closed. Each person is shown finished
 * work once, for a few seconds (`use-seen-dashboard-work.ts`); the list keeps
 * it this long so that happens for someone who opens the dashboard later.
 */
export const DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS = 24 * 60 * 60 * 1000

/** A dashboard's slug, as every route and event that names one takes it. */
export const dashboardSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).max(200)

const DASHBOARD_CHANGE_NOTE_MAX = 200

/** A Viewer's change request, the place a comment pointed, and the agent's mark for work started from chat. */
const DASHBOARD_WORK_KINDS = ['request', 'comment', 'mark'] as const
const DASHBOARD_WORK_STATUSES = ['pending', 'approved', 'declined', 'withdrawn', 'done'] as const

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
 * that only look like one. It is the dashboard's own route, so never the
 * frame's whole path: that can begin with one viewer's pass for the frame
 * (`/api/d/<pass>/…`), and a stored route is shown to everyone on the agent.
 * `dashboardRoute` never writes one; this refuses one written by anything else.
 */
const DASHBOARD_ROUTE_MAX = 2000
const ROUTE = /^\/(?!api\/d\/)[\x21-\x7E]*$/
/**
 * How much of an element's text is kept. A card shows all of it and the agent
 * is given all of it, so the Owner approves what they saw; a longer text is
 * cut here with an ellipsis (`anchorAt`), which is the one character more.
 */
export const DASHBOARD_ANCHOR_LABEL_MAX = 40

/**
 * Where a request or comment points: an anchor (`dashboard-inspect-schema.ts`),
 * the dashboard's own route it was made on, and how the element read at the
 * time, which is what the agent and the card are told when the element itself
 * can no longer be found.
 */
export const dashboardAnchorSchema = dashboardAnchorPointSchema.extend({
  selector: z.string().max(DASHBOARD_SELECTOR_MAX).regex(INSPECTOR_SELECTOR, 'must be a selector the dashboard wrote'),
  /** The dashboard's own route (`dashboardRoute`): an anchor is drawn only on the page it was made on. */
  route: z.string().max(DASHBOARD_ROUTE_MAX).regex(ROUTE, 'must be a path'),
  /** The words the element was known by when it was pointed at: its own text, else its label, else the text around it. */
  text: singleLine(DASHBOARD_ANCHOR_LABEL_MAX + 1),
})
export type DashboardAnchor = z.infer<typeof dashboardAnchorSchema>

/** What the agent says it changed. No route: the mark is drawn on whichever page has the element. */
export const dashboardChangeMarkSchema = z.object({
  selector: singleLine(DASHBOARD_SELECTOR_MAX).min(1),
  note: singleLine(DASHBOARD_CHANGE_NOTE_MAX).min(1),
  /** Epoch milliseconds. */
  at: z.number().int().nonnegative(),
})
export type DashboardChangeMark = z.infer<typeof dashboardChangeMarkSchema>

/**
 * `dashboardComment` in the body of `POST /api/agents/:id/sessions`: where the
 * comment that starts the session points, so the dashboard shows the agent at
 * that element while the session works. The words are not stored: they are
 * the session's first message.
 */
export const sessionDashboardCommentSchema = z.object({
  dashboardSlug: dashboardSlugSchema,
  anchor: dashboardAnchorSchema,
})
export type SessionDashboardComment = z.infer<typeof sessionDashboardCommentSchema>

/** The container's `dashboard-change-marked` event. Capped: any container holding a valid token controls this body. */
export const dashboardChangeMarkedEventSchema = z.object({
  dashboardSlug: dashboardSlugSchema,
  sessionId: z.string().min(1).max(200),
  selector: z.string().trim().pipe(singleLine(DASHBOARD_SELECTOR_MAX).min(1)),
  note: z.string().trim().pipe(singleLine(DASHBOARD_CHANGE_NOTE_MAX).min(1)),
})

const personSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  email: z.string().optional(),
  image: z.string().nullable().optional(),
  avatarOverride: z.string().nullable().optional(),
  avatarColor: z.string().nullable().optional(),
})

/** One row as a dashboard shows it. */
const dashboardWorkViewSchema = z.object({
  id: z.string(),
  kind: z.enum(DASHBOARD_WORK_KINDS),
  status: z.enum(DASHBOARD_WORK_STATUSES),
  /** Null for a mark: the agent names the element it changed in `changed`. */
  anchor: dashboardAnchorSchema.nullable(),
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
export type DashboardWorkView = z.infer<typeof dashboardWorkViewSchema>

export const dashboardWorkListSchema = z.object({
  work: z.array(dashboardWorkViewSchema),
  /** The caller may approve and decline: the agent's Owner. */
  canDecide: z.boolean(),
  /**
   * Epoch milliseconds: finished work that ended at or before this has already
   * been shown to the caller, on any device, and is not drawn for them again.
   */
  seenThrough: z.number().int().nonnegative(),
})

export type DashboardWorkList = z.infer<typeof dashboardWorkListSchema>

/** `POST …/work/seen`: the caller has now been shown the finished work that ended at or before `through`. */
export const markDashboardWorkSeenBodySchema = z.object({ through: z.number().int().nonnegative() })

/** The feed hint that tells open dashboards to read their list again. */
export const DASHBOARD_WORK_CHANGED_EVENT = 'dashboard_work_changed'
