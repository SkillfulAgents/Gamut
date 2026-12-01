import { Hono } from 'hono'
import { Authenticated } from '../middleware/auth'
import { buildHomeCardHealth } from '@shared/lib/services/home-card-health-service'
import { parseActivityDays, parseActivityTzOffset } from './activity-query'
import { getHomeAgents } from './home-agent-scope'

const homeCardHealth = new Hono()

homeCardHealth.use('*', Authenticated())

// GET /api/home-card-health - compact automation descriptors and chart series
// for Card view. Graph topology is deliberately owned by /api/home-graph.
homeCardHealth.get('/', async (c) => {
  try {
    const agents = await getHomeAgents(c)
    const active = new Map(await Promise.all(agents.map(async (agent) =>
      [agent.slug, new Set((await agent.live()).activeSessionIds)] as const)))
    return c.json(await buildHomeCardHealth({
      agents,
      days: parseActivityDays(c.req.query('days')),
      tzOffsetMinutes: parseActivityTzOffset(c.req.query('tz')),
      isSessionLive: (agentSlug: string, sessionId: string) => active.get(agentSlug)?.has(sessionId) ?? false,
    }))
  } catch (error) {
    console.error('Failed to build home card health:', error)
    return c.json({ error: 'Failed to build home card health' }, 500)
  }
})

export default homeCardHealth
