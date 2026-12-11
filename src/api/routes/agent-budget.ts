import { Hono } from 'hono'
import { AgentRead, getAgentId } from '../middleware/auth'
import { spendByWindow } from '@shared/lib/services/agent-spend-service'

// Mounted at /api/agents/:id/budget, where the agent router's
// Authenticated() and ResolveAgent() middleware already apply.
const agentBudget = new Hono()

// Anyone with a role on the agent sees what it spent.
agentBudget.get('/', AgentRead(), async (c) => c.json({ spend: await spendByWindow(getAgentId(c)) }))

export default agentBudget
