import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { AgentAdmin, AgentRead, getAgentId } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { agentBudgetLimitPatchSchema } from '@shared/lib/config/agent-budget-schema'
import { getSettings, updateAgentBudgetLimit } from '@shared/lib/config/settings'
import { logAuditEvent } from '@shared/lib/services/audit-log-service'
import { spendByWindow } from '@shared/lib/services/agent-spend-service'
import { globalFeed } from '@shared/lib/notifications/global-feed'

// Mounted at /api/agents/:id/budget, where the agent router's
// Authenticated() and ResolveAgent() middleware already apply.
const agentBudget = new Hono()

// Anyone with a role on the agent sees what it spent.
agentBudget.get('/', AgentRead(), async (c) => {
  const slug = getAgentId(c)
  return c.json({ spend: await spendByWindow(slug), limits: (await getSettings()).agentBudgetLimits?.[slug] ?? {} })
})

// Owners and admins only, as for the agent's capability policy.
agentBudget.put('/',
  AgentAdmin(),
  bodyLimit({ maxSize: 1024 }),
  zValidator('json', agentBudgetLimitPatchSchema),
  async (c) => {
    const slug = getAgentId(c)
    const { window, limitUsd } = c.req.valid('json')
    const limits = await updateAgentBudgetLimit(slug, window, limitUsd)
    await logAuditEvent({
      userId: getCurrentUserId(c),
      object: 'policy',
      objectId: slug,
      action: 'updated',
      details: { type: 'budget', window, limitUsd },
    })
    globalFeed.publish({ type: 'agent_budget_changed', agentSlug: slug })
    return c.json({ limits })
  },
)

export default agentBudget
