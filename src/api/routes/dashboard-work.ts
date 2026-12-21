/**
 * What is pinned to the elements of a dashboard, for anyone with a role on the
 * agent (`AgentRead`; a non-member gets 403 from the guard): the list the
 * dashboard draws from, and how far this person has been shown finished work.
 * A Viewer's requests are raised and decided in `dashboard-requests.ts`.
 * Mounted on the agents router, under its `Authenticated()` and `ResolveAgent()`.
 */
import type { Context, Hono } from 'hono'
import { AgentRead, getAgentId, getAuthorizedAgentRole, getResolvedAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { dashboardSlugSchema, markDashboardWorkSeenBodySchema, type DashboardWorkList } from '@shared/lib/dashboard-work/schema'
import {
  closeDashboardWork,
  dashboardWorkSeenThrough,
  listDashboardWork,
  markDashboardWorkSeen,
  publishDashboardWorkChanged,
  type DashboardRef,
} from '@shared/lib/dashboard-work/service'
import { returnStalledApprovalsToPending } from '@shared/lib/dashboard-work/requests'
import { announceClosedDashboardWork, reportDashboardWorkError } from '@shared/lib/dashboard-work/lifecycle'

/** The route's dashboard, or null when the slug is not one. */
export function dashboardRef(c: Context): DashboardRef | null {
  const dashboardSlug = dashboardSlugSchema.safeParse(c.req.param('dashboardSlug'))
  return dashboardSlug.success ? { agentSlug: getAgentId(c), dashboardSlug: dashboardSlug.data } : null
}

export function registerDashboardWorkRoutes(agents: Hono): void {
  agents.get('/:id/dashboards/:dashboardSlug/work', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    try {
      const canDecide = getAuthorizedAgentRole(c) === 'owner'
      const userId = getCurrentUserId(c)
      const read = () => listDashboardWork(ref, { userId, canDecide })
      // What this person has been shown does not depend on the list: both are read at once.
      const [listed, seenThrough] = await Promise.all([read(), dashboardWorkSeenThrough(ref, userId)])
      let work = listed
      // Approved rows are visible to every reader. Only they can need recovery
      // after a missed turn end or a restart during approval.
      const approved = work.filter(row => row.status === 'approved')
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
      // An approval still starting its session is left as it is, and so is
      // the list: only one that was returned to pending makes the list stale.
      if (approved.some(row => row.sessionId === null) && await returnStalledApprovalsToPending(ref)) {
        publishDashboardWorkChanged(ref)
        reconcile = true
      }
      if (reconcile) work = await read()
      const list: DashboardWorkList = { work, canDecide, seenThrough }
      return c.json(list)
    } catch (error) {
      reportDashboardWorkError(error, 'list', ref)
      return c.json({ error: 'Failed to load what is pinned to the dashboard' }, 500)
    }
  })

  // The caller has been shown this dashboard's finished work: it is theirs
  // alone, so it tells nobody and changes nothing anyone else sees.
  agents.post('/:id/dashboards/:dashboardSlug/work/seen', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    const body = markDashboardWorkSeenBodySchema.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'Invalid request' }, 400)
    try {
      await markDashboardWorkSeen(ref, getCurrentUserId(c), body.data.through)
      return c.body(null, 204)
    } catch (error) {
      reportDashboardWorkError(error, 'seen', ref)
      return c.json({ error: 'Failed to save' }, 500)
    }
  })
}
