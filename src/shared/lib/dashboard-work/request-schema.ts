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

/** `POST …/requests`, from someone who cannot instruct the agent: a request that waits for the Owner. */
export const raiseDashboardRequestBodySchema = z.object({
  anchor: dashboardAnchorSchema,
  body: z.string().trim().min(1).max(DASHBOARD_REQUEST_BODY_MAX),
})

export const decideDashboardRequestBodySchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve') }),
  z.object({ decision: z.literal('decline'), reason: z.string().trim().max(DASHBOARD_REQUEST_DECLINE_REASON_MAX).optional() }),
])
export type DashboardRequestDecision = z.infer<typeof decideDashboardRequestBodySchema>
