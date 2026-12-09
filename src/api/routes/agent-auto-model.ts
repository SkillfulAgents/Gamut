import { Hono } from 'hono'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { suggestModelTier } from '@shared/lib/auto-model/suggest-tier'
import { suggestModelTierSchema } from '@shared/lib/auto-model/suggest-tier-schema'
import { isExperimentEnabled } from '@shared/lib/services/user-settings-service'
import { listAgentSkillNames } from '@shared/lib/skills'
import { AgentUser, getResolvedAgent } from '../middleware/auth'

export const agentAutoModelRoutes = new Hono()

// POST /api/agents/:id/suggest-model-tier - The tier of model the message being
// written to this agent needs. The composer maps it to a model of its connection.
agentAutoModelRoutes.post('/:id/suggest-model-tier', AgentUser(), async (c) => {
  if (!(await isExperimentEnabled(getCurrentUserId(c), 'auto-model'))) return c.json({ error: 'Not found' }, 404)
  const parsed = suggestModelTierSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'Invalid message' }, 400)
  const agent = getResolvedAgent(c)
  const skills = await listAgentSkillNames(agent)
  return c.json({ tier: await suggestModelTier(parsed.data, { name: agent.name, description: agent.description, skills }) })
})
