/**
 * What is pinned to the elements of a dashboard, for anyone with a role on the
 * agent (`AgentRead`; a non-member gets 403 from the guard): the list the
 * dashboard draws from, and how far this person has been shown finished work.
 * Mounted on the agents router, under its `Authenticated()` and `ResolveAgent()`.
 */
import type { Context, Hono } from 'hono'
import { AgentRead, getAgentId, getResolvedAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { dashboardSlugSchema, markDashboardWorkSeenBodySchema, type DashboardWorkList } from '@shared/lib/dashboard-work/schema'
import {
  closeDashboardWork,
  dashboardWorkSeenThrough,
  listDashboardWork,
  markDashboardWorkSeen,
  type DashboardRef,
} from '@shared/lib/dashboard-work/service'
import { announceClosedDashboardWork, reportDashboardWorkError } from '@shared/lib/dashboard-work/lifecycle'

/** The route's dashboard, or null when the slug is not one. */
function dashboardRef(c: Context): DashboardRef | null {
  const dashboardSlug = dashboardSlugSchema.safeParse(c.req.param('dashboardSlug'))
  return dashboardSlug.success ? { agentSlug: getAgentId(c), dashboardSlug: dashboardSlug.data } : null
}

export function registerDashboardWorkRoutes(agents: Hono): void {
  agents.get('/:id/dashboards/:dashboardSlug/work', AgentRead(), async (c) => {
    const ref = dashboardRef(c)
    if (!ref) return c.json({ error: 'Invalid dashboard' }, 400)
    try {
      // What this person has been shown does not depend on the list: both are read at once.
      const [listed, seenThrough] = await Promise.all([listDashboardWork(ref), dashboardWorkSeenThrough(ref, getCurrentUserId(c))])
      let work = listed
      // Only rows at work can need closing: a turn end the host missed.
      const approved = work.filter(row => row.status === 'approved')
      if (approved.length > 0) {
        const { activeSessionIds } = await getResolvedAgent(c).live()
        const active = new Set(activeSessionIds)
        if (approved.some(row => row.sessionId !== null && !active.has(row.sessionId))) {
          const closed = await closeDashboardWork(ref.agentSlug, { stillActive: activeSessionIds, dashboardSlug: ref.dashboardSlug })
          announceClosedDashboardWork(ref.agentSlug, closed)
          // Another reader may have won the update. Either way our list is stale.
          work = await listDashboardWork(ref)
        }
      }
      const list: DashboardWorkList = { work, seenThrough }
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
