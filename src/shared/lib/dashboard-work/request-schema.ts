import { z } from 'zod'
import { dashboardAnchorSchema } from './schema'

/**
 * A Viewer's change request: the bodies its routes take
 * (`routes/dashboard-requests.ts`) and its limits. Renderer-safe, like
 * `schema.ts`, which has the row every kind of dashboard work shares.
 */

const DASHBOARD_REQUEST_BODY_MAX = 2000
const DASHBOARD_REQUEST_DECLINE_REASON_MAX = 500

/**
 * How many requests one person may have waiting on one agent at a time. A
 * Viewer needs no one's leave to raise one, and each waiting request is a pin
 * on a dashboard, a decision for the Owner and a row in the Owner's inbox. The
 * limit bounds all three: a withdrawn request's inbox rows are deleted with
 * it, so no more than this many of one person's requests are in an Owner's
 * inbox undecided. It does not bound how often the Owner is told: raising and
 * withdrawing in a loop still shows a notice each time.
 */
export const DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON = 10

/**
 * How long an approval may go without a session before the request waits
 * again. Starting the session takes seconds; an approval still without one
 * after this was cut off (the server stopped, or the write that attaches the
 * session failed) and nobody could otherwise decide, withdraw or close it.
 */
export const DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS = 5 * 60 * 1000

/**
 * The longest route a request's anchor may carry. Of what a Viewer's browser
 * sends, the route is the widest thing that reaches the agent on approval, so
 * a request's is held to what the Owner's card can show: a real page of a
 * dashboard is far shorter. A comment's anchor keeps its own limit: whoever
 * leaves a comment can instruct the agent anyway.
 */
export const DASHBOARD_REQUEST_ROUTE_MAX = 200

/** `POST …/requests`, from someone who cannot instruct the agent: a request that waits for the Owner. */
export const raiseDashboardRequestBodySchema = z.object({
  anchor: dashboardAnchorSchema.extend({ route: dashboardAnchorSchema.shape.route.max(DASHBOARD_REQUEST_ROUTE_MAX) }),
  body: z.string().trim().min(1).max(DASHBOARD_REQUEST_BODY_MAX),
})

export const decideDashboardRequestBodySchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve') }),
  z.object({ decision: z.literal('decline'), reason: z.string().trim().max(DASHBOARD_REQUEST_DECLINE_REASON_MAX).optional() }),
])
export type DashboardRequestDecision = z.infer<typeof decideDashboardRequestBodySchema>
