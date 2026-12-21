/**
 * A Viewer's change request on a dashboard: raising it, the Owner's decision,
 * and taking it back. Mounted on the agents router (under its
 * `Authenticated()` and `ResolveAgent()`), which hands in the one way a
 * session is started so an approval starts its session through the same code
 * as `POST /:id/sessions`.
 *
 * Who may do what:
 * - raise: a Viewer, who cannot instruct the agent. Nothing reaches the agent
 *   here. Anyone who can instruct it comments instead, and is refused.
 * - withdraw: whoever raised it, while it waits.
 * - decide: the agent's Owner (`AgentAdmin`; an instance admin counts as one).
 */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { AgentAdmin, AgentRead, getAuthorizedAgentRole, getResolvedAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { getUserAgentRole } from '@shared/lib/services/agent-acl-role'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import {
  DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON,
  decideDashboardRequestBodySchema,
  raiseDashboardRequestBodySchema,
} from '@shared/lib/dashboard-work/request-schema'
import { anchorOfDashboardWork, publishDashboardWorkChanged } from '@shared/lib/dashboard-work/service'
import {
  approveDashboardRequest,
  attachSessionToApprovedRequest,
  declineDashboardRequest,
  getDashboardRequest,
  raiseDashboardRequest,
  returnApprovedRequestToPending,
  withdrawDashboardRequest,
  withdrawRequestsOfFormerMember,
} from '@shared/lib/dashboard-work/requests'
import { reportDashboardWorkError } from '@shared/lib/dashboard-work/lifecycle'
import { forgetWithdrawnRequests, notifyRequestDecided, notifyRequestRaised } from '@shared/lib/dashboard-work/request-notifications'
import { buildApprovedRequestMessage } from '@shared/lib/dashboard-work/request-message'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import { dashboardRef } from './dashboard-work'

const startedSessionSchema = z.object({ id: z.string().min(1) })

interface DashboardRequestRouteDeps {
  /**
   * Start a session on the route's agent for the caller, with `message` as its
   * first message: the body of `POST /:id/sessions`, so limits, attribution,
   * naming and failure handling are that route's. 201 with the session on
   * success. A failure is that route's own answer too: it does not throw.
   */
  startSession: (c: Context, message: string) => Promise<Response>
}

/** What each of these people is called, in one read. */
async function namesOf(userIds: readonly string[]): Promise<(userId: string) => string> {
  const people = await getUserSummaries(userIds)
  return (userId) => people.get(userId)?.name || 'A teammate'
}

export function registerDashboardRequestRoutes(agents: Hono, { startSession }: DashboardRequestRouteDeps): void {
  agents.post('/:id/dashboards/:dashboardSlug/requests', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    // A request is how someone who cannot instruct the agent asks. Anyone who
    // can leaves a comment, which goes straight to the agent.
    if (getAuthorizedAgentRole(c) !== 'viewer') return c.json({ error: 'You can instruct this agent yourself: leave a comment on the dashboard.' }, 403)
    const body = raiseDashboardRequestBodySchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid request' }, 400)
    const userId = getCurrentUserId(c)
    try {
      const id = await raiseDashboardRequest({ ...ref, requesterUserId: userId, anchor: body.data.anchor, body: body.data.body })
      if (!id) {
        return c.json({ error: `You have ${DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON} requests waiting on this agent. Withdraw one, or wait for the owner to decide.` }, 429)
      }
      publishDashboardWorkChanged(ref)
      trackServerEvent('dashboard_request_raised', {})
      const nameOf = await namesOf([userId])
      await notifyRequestRaised(ref, { id, requesterName: nameOf(userId), agentName: getResolvedAgent(c).name, body: body.data.body })
      return c.json({ id, status: 'pending' }, 201)
    } catch (error) {
      reportDashboardWorkError(error, 'raise', ref)
      return c.json({ error: 'Failed to send the request' }, 500)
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
      const anchor = request && anchorOfDashboardWork(request)
      if (!request || request.kind !== 'request' || !request.requesterUserId || !anchor) return c.json({ error: 'Request not found' }, 404)
      // A request is from someone on the agent. Its requester may have lost
      // their role since (removed, or left). This is the one place that acts
      // on it: what they still had waiting is closed when an Owner next tries
      // to decide it, so nothing is started for a person who can no longer
      // see the dashboard.
      if (request.status === 'pending' && !(await getUserAgentRole(request.requesterUserId, ref.agentSlug))) {
        await forgetWithdrawnRequests(ref, await withdrawRequestsOfFormerMember(ref.agentSlug, request.requesterUserId))
        return c.json({ error: 'The person who asked no longer has access to this agent, so their request was closed.' }, 409)
      }
      const nameOf = await namesOf([userId, request.requesterUserId])
      const requester = { id: request.id, requesterUserId: request.requesterUserId, deciderName: nameOf(userId), agentName: getResolvedAgent(c).name }

      if (body.data.decision === 'decline') {
        if (!(await declineDashboardRequest(ref, requestId, userId, body.data.reason))) return c.json({ error: 'This request was already decided' }, 409)
        publishDashboardWorkChanged(ref)
        trackServerEvent('dashboard_request_declined', { withReason: !!body.data.reason })
        await notifyRequestDecided(ref, requester, { approved: false, reason: body.data.reason })
        return c.json({ status: 'declined' })
      }

      // The change count of this one update is the decision: of any number of
      // approvals (and declines, and a withdrawal) at once, one wins, and only
      // the winner goes on to start a session.
      if (!(await approveDashboardRequest(ref, requestId, userId))) return c.json({ error: 'This request was already decided' }, 409)
      const started = await startSession(c, buildApprovedRequestMessage({
        requesterName: nameOf(request.requesterUserId),
        dashboardSlug: ref.dashboardSlug,
        anchor,
        body: request.body,
      }))
      const session = started.status === 201 ? startedSessionSchema.safeParse(await started.clone().json().catch(() => null)) : null
      if (!session?.success) {
        // No session, so nothing was asked of the agent: the request waits
        // again and the approver sees why (the session route's own answer).
        // This is the one way back the route has: `startSession` answers a
        // failure and does not throw one.
        await returnApprovedRequestToPending(ref, requestId)
        publishDashboardWorkChanged(ref)
        return started
      }
      await attachSessionToApprovedRequest(ref, requestId, session.data.id)
      publishDashboardWorkChanged(ref)
      trackServerEvent('dashboard_request_approved', {})
      await notifyRequestDecided(ref, requester, { approved: true, sessionId: session.data.id })
      return c.json({ status: 'approved', sessionId: session.data.id })
    } catch (error) {
      reportDashboardWorkError(error, 'decide', ref)
      return c.json({ error: 'Failed to decide the request' }, 500)
    }
  })

  agents.post('/:id/dashboards/:dashboardSlug/requests/:requestId/withdraw', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    try {
      // Someone else's request and one already decided answer alike: there is nothing of the caller's to withdraw.
      const requestId = c.req.param('requestId')
      if (!(await withdrawDashboardRequest(ref, requestId, getCurrentUserId(c)))) return c.json({ error: 'This request can no longer be withdrawn' }, 409)
      publishDashboardWorkChanged(ref)
      await forgetWithdrawnRequests(ref, [requestId])
      return c.json({ status: 'withdrawn' })
    } catch (error) {
      reportDashboardWorkError(error, 'withdraw', ref)
      return c.json({ error: 'Failed to withdraw the request' }, 500)
    }
  })
}
