/**
 * Work pinned to an element of a dashboard: the requests a Viewer raises, the
 * Owner's decision, and where a comment pointed. Mounted on the agents router
 * (under its `Authenticated()` and `ResolveAgent()`), which hands in the one
 * way a session is started so an approval starts its session through the same
 * code as `POST /:id/sessions`.
 *
 * Who may do what:
 * - read, raise, withdraw: anyone with a role on the agent (`AgentRead`). A
 *   non-member gets 403 from the guard.
 * - what `POST …/requests` means is the caller's role: a Viewer raises a
 *   request that waits; anyone who can instruct the agent records where the
 *   comment they just sent points. A Viewer's words never reach the agent here.
 * - decide: the agent's Owner (`AgentAdmin`; an instance admin counts as one).
 */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { AgentAdmin, AgentRead, getAgentId, getAuthorizedAgentRole, getResolvedAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getUserAgentRole } from '@shared/lib/services/agent-acl-role'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import {
  DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON,
  decideDashboardRequestBodySchema,
  markDashboardWorkSeenBodySchema,
  raiseDashboardRequestBodySchema,
  recordDashboardCommentBodySchema,
  type DashboardRequestList,
} from '@shared/lib/dashboard-requests/schema'
import {
  anchorOfDashboardRequest,
  approveDashboardRequest,
  attachSessionToApprovedRequest,
  closeDashboardWork,
  dashboardWorkSeenThrough,
  markDashboardWorkSeen,
  declineDashboardRequest,
  getDashboardRequest,
  listDashboardRequests,
  publishDashboardRequestsChanged,
  raiseDashboardRequest,
  recordDashboardComment,
  returnApprovedRequestToPending,
  returnStalledApprovalsToPending,
  withdrawDashboardRequest,
  withdrawRequestsOfFormerMember,
  type DashboardRef,
} from '@shared/lib/dashboard-requests/service'
import {
  announceClosedDashboardWork,
  notifyRequestDecided,
  notifyRequestRaised,
  reportDashboardRequestError,
} from '@shared/lib/dashboard-requests/lifecycle'
import { buildApprovedRequestMessage } from '@shared/lib/dashboard-requests/request-message'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'

const dashboardSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).max(200)
const startedSessionSchema = z.object({ id: z.string().min(1) })

export interface DashboardRequestRouteDeps {
  /**
   * Start a session on the route's agent for the caller, with `message` as its
   * first message: the body of `POST /:id/sessions`, so limits, attribution,
   * naming and failure handling are that route's. 201 with the session on success.
   */
  startSession: (c: Context, message: string) => Promise<Response>
}

/** The route's dashboard, or null when the slug is not one. */
function dashboardRef(c: Context): DashboardRef | null {
  const dashboardSlug = dashboardSlugSchema.safeParse(c.req.param('dashboardSlug'))
  return dashboardSlug.success ? { agentSlug: getAgentId(c), dashboardSlug: dashboardSlug.data } : null
}

async function nameOf(userId: string): Promise<string> {
  return (await getUserSummaries([userId])).get(userId)?.name || 'A teammate'
}

export function registerDashboardRequestRoutes(agents: Hono, { startSession }: DashboardRequestRouteDeps): void {
  agents.get('/:id/dashboards/:dashboardSlug/requests', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    try {
      const canDecide = getAuthorizedAgentRole(c) === 'owner'
      const userId = getCurrentUserId(c)
      const read = () => listDashboardRequests(ref, { userId, canDecide })
      let requests = await read()
      // Approved rows are visible to every reader. Only they can need recovery
      // after a missed turn end or a restart during approval.
      const approved = requests.filter(row => row.status === 'approved')
      let reconcile = false
      if (approved.some(row => row.sessionId !== null)) {
        const { activeSessionIds } = await getResolvedAgent(c).live()
        const active = new Set(activeSessionIds)
        if (approved.some(row => row.sessionId !== null && !active.has(row.sessionId))) {
          const closed = await closeDashboardWork(ref.agentSlug, { stillActive: activeSessionIds, dashboardSlug: ref.dashboardSlug })
          await announceClosedDashboardWork(ref.agentSlug, closed)
          // Another reader may have won the update. Either way our list is stale.
          reconcile = true
        }
      }
      if (approved.some(row => row.sessionId === null)) {
        if (await returnStalledApprovalsToPending(ref)) publishDashboardRequestsChanged(ref)
        reconcile = true
      }
      if (reconcile) requests = await read()
      const list: DashboardRequestList = {
        requests,
        canDecide,
        seenThrough: await dashboardWorkSeenThrough(ref, userId),
      }
      return c.json(list)
    } catch (error) {
      reportDashboardRequestError(error, 'list', ref)
      return c.json({ error: 'Failed to load the dashboard\'s requests' }, 500)
    }
  })

  agents.post('/:id/dashboards/:dashboardSlug/requests', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    const json: unknown = await c.req.json().catch(() => null)
    const userId = getCurrentUserId(c)
    try {
      if (getAuthorizedAgentRole(c) === 'viewer') {
        const body = raiseDashboardRequestBodySchema.safeParse(json)
        if (!body.success) return c.json({ error: 'Invalid request' }, 400)
        const id = await raiseDashboardRequest({ ...ref, requesterUserId: userId, anchor: body.data.anchor, body: body.data.body })
        if (!id) {
          return c.json({ error: `You have ${DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON} requests waiting on this agent. Withdraw one, or wait for the owner to decide.` }, 429)
        }
        publishDashboardRequestsChanged(ref)
        trackServerEvent('dashboard_request_raised', {})
        await notifyRequestRaised(ref, { id, requesterName: await nameOf(userId), body: body.data.body })
        return c.json({ id, status: 'pending' }, 201)
      }

      const body = recordDashboardCommentBodySchema.safeParse(json)
      if (!body.success) return c.json({ error: 'Invalid comment' }, 400)
      // The session is the comment's own: the one the caller just started by
      // sending it. Someone else's session is not theirs to pin, and answers
      // as a missing one does. Without sign-in there is one person and no starter recorded.
      const agentSessions = getResolvedAgent(c).sessions
      if (!(await agentSessions.get(body.data.sessionId))) return c.json({ error: 'Session not found' }, 404)
      if (isAuthMode() && (await agentSessions.metadata(body.data.sessionId))?.createdByUserId !== userId) return c.json({ error: 'Session not found' }, 404)
      await recordDashboardComment({ ...ref, userId, anchor: body.data.anchor, sessionId: body.data.sessionId })
      publishDashboardRequestsChanged(ref)
      return c.json({ status: 'approved' }, 201)
    } catch (error) {
      reportDashboardRequestError(error, 'raise', ref)
      return c.json({ error: 'Failed to save' }, 500)
    }
  })

  // The caller has been shown this dashboard's finished work: it is theirs
  // alone, so it tells nobody and changes nothing anyone else sees.
  agents.post('/:id/dashboards/:dashboardSlug/requests/seen', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    const body = markDashboardWorkSeenBodySchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid request' }, 400)
    try {
      await markDashboardWorkSeen(ref, getCurrentUserId(c), body.data.through)
      return c.body(null, 204)
    } catch (error) {
      reportDashboardRequestError(error, 'seen', ref)
      return c.json({ error: 'Failed to save' }, 500)
    }
  })

  agents.post('/:id/dashboards/:dashboardSlug/requests/:requestId/decision', AgentAdmin(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    const body = decideDashboardRequestBodySchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid decision' }, 400)
    const requestId = c.req.param('requestId')
    const userId = getCurrentUserId(c)
    try {
      const request = await getDashboardRequest(ref, requestId)
      const anchor = request && anchorOfDashboardRequest(request)
      if (!request || request.kind !== 'request' || !request.requesterUserId || !anchor) return c.json({ error: 'Request not found' }, 404)
      // A request is from someone on the agent. Its requester may have lost
      // their role since (removed, or left); removal withdraws what waits, and
      // this catches one it missed, so nothing is started for a person who
      // can no longer see the dashboard.
      if (request.status === 'pending' && !(await getUserAgentRole(request.requesterUserId, ref.agentSlug))) {
        await withdrawRequestsOfFormerMember(ref.agentSlug, request.requesterUserId)
        return c.json({ error: 'The person who asked no longer has access to this agent, so their request was closed.' }, 409)
      }
      const requester = { id: request.id, requesterUserId: request.requesterUserId, deciderName: await nameOf(userId) }

      if (body.data.decision === 'decline') {
        if (!(await declineDashboardRequest(ref, requestId, userId, body.data.reason))) return c.json({ error: 'This request was already decided' }, 409)
        publishDashboardRequestsChanged(ref)
        trackServerEvent('dashboard_request_declined', { withReason: !!body.data.reason })
        await notifyRequestDecided(ref, requester, { approved: false, reason: body.data.reason })
        return c.json({ status: 'declined' })
      }

      // The change count of this one update is the decision: of any number of
      // approvals (and declines, and a withdrawal) at once, one wins, and only
      // the winner goes on to start a session.
      if (!(await approveDashboardRequest(ref, requestId, userId))) return c.json({ error: 'This request was already decided' }, 409)
      let started: Response
      try {
        started = await startSession(c, buildApprovedRequestMessage({
          requesterName: await nameOf(request.requesterUserId),
          dashboardSlug: ref.dashboardSlug,
          anchor,
          body: request.body,
        }))
      } catch (error) {
        await returnApprovedRequestToPending(ref, requestId)
        throw error
      }
      const session = started.status === 201 ? startedSessionSchema.safeParse(await started.clone().json().catch(() => null)) : null
      if (!session?.success) {
        // No session, so nothing was asked of the agent: the request waits
        // again and the approver sees why (the session route's own answer).
        await returnApprovedRequestToPending(ref, requestId)
        publishDashboardRequestsChanged(ref)
        return started
      }
      await attachSessionToApprovedRequest(ref, requestId, session.data.id)
      publishDashboardRequestsChanged(ref)
      trackServerEvent('dashboard_request_approved', {})
      await notifyRequestDecided(ref, requester, { approved: true, sessionId: session.data.id })
      return c.json({ status: 'approved', sessionId: session.data.id })
    } catch (error) {
      reportDashboardRequestError(error, 'decide', ref)
      return c.json({ error: 'Failed to decide the request' }, 500)
    }
  })

  agents.post('/:id/dashboards/:dashboardSlug/requests/:requestId/withdraw', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    try {
      // Someone else's request and one already decided answer alike: there is nothing of the caller's to withdraw.
      if (!(await withdrawDashboardRequest(ref, c.req.param('requestId'), getCurrentUserId(c)))) return c.json({ error: 'This request can no longer be withdrawn' }, 409)
      publishDashboardRequestsChanged(ref)
      return c.json({ status: 'withdrawn' })
    } catch (error) {
      reportDashboardRequestError(error, 'withdraw', ref)
      return c.json({ error: 'Failed to withdraw the request' }, 500)
    }
  })
}
