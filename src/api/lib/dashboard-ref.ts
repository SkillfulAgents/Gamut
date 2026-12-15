import type { Context } from 'hono'
import { z } from 'zod'
import type { DashboardRef } from '@shared/lib/dashboard-requests/service'
import { getAgentId } from '../middleware/auth'

/** A dashboard's slug is its folder name under artifacts (WIDGET_SLUG_REGEX). */
const dashboardSlugSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).max(200)

/** The route's dashboard, or null when the slug is not one. */
export function dashboardRef(c: Context): DashboardRef | null {
  const dashboardSlug = dashboardSlugSchema.safeParse(c.req.param('dashboardSlug'))
  return dashboardSlug.success ? { agentSlug: getAgentId(c), dashboardSlug: dashboardSlug.data } : null
}
