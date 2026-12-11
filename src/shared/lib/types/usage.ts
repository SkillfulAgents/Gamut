import { z } from 'zod'
import { agentBudgetLimitsSchema } from '../config/agent-budget-schema'

export interface UsageByAgent {
  agentSlug: string
  agentName: string
  cost: number
  totalTokens: number
}

export interface UsageByModel {
  model: string
  cost: number
  totalTokens: number
}

export interface DailyUsageEntry {
  date: string
  totalCost: number
  totalTokens: number
  byAgent: UsageByAgent[]
  byModel: UsageByModel[]
}

export interface UsageResponse {
  daily: DailyUsageEntry[]
}

export interface SessionUsageTotals {
  totalCost: number
  totalTokens: number
  priceMissing: boolean
  usageIncomplete: boolean
}

/** GET /api/agents/:id/budget: the agent's spend in each rolling window, and its limits. */
export const agentBudgetSchema = z.object({ spend: z.object({ day: z.number(), week: z.number(), '30d': z.number() }), limits: agentBudgetLimitsSchema })
