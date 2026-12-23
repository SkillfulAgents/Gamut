import { Hono } from 'hono'
import { listAgents } from '@shared/lib/services/agent-service'
import { agents as catalog } from '@shared/lib/agent-actor'
import { subDays, format, addDays, startOfDay } from 'date-fns'
import type { DailyUsageEntry, UsageByAgent, UsageByModel, UsageResponse } from '@shared/lib/types/usage'
import { Authenticated } from '../middleware/auth'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { db } from '@shared/lib/db'
import { agentAcl } from '@shared/lib/db/schema'
import { eq } from 'drizzle-orm'

/**
 * Normalize non-standard model names to canonical Anthropic names so that
 * pricing can be looked up and the chart consolidates equivalent models.
 *
 * Handles:
 * - OpenRouter: "anthropic/claude-4.6-opus-20260205" → "claude-opus-4-6"
 * - Bedrock:    "us.anthropic.claude-opus-4-6-v1"    → "claude-opus-4-6"
 *               "global.anthropic.claude-sonnet-4-6"  → "claude-sonnet-4-6"
 */
function normalizeModelName(model: string): string {
  // Bedrock format: "{region}.anthropic.{model-id}" or "anthropic.{model-id}"
  // Strip region prefix and "anthropic." prefix, then strip trailing "-v1:0" / "-v1" suffixes
  const bedrockMatch = model.match(/^(?:[\w-]+\.)?anthropic\.(.+)$/)
  if (bedrockMatch) {
    return bedrockMatch[1].replace(/-v\d+(?::\d+)?$/, '')
  }

  // OpenRouter format: "anthropic/claude-{version}-{family}-{date}"
  const stripped = model.includes('/') ? model.split('/').pop()! : model
  const openRouterMatch = stripped.match(/^claude-(\d+(?:\.\d+)?)-(\w+)(?:-\d+)?$/)
  if (openRouterMatch) {
    const [, version, family] = openRouterMatch
    const normalizedVersion = version.replace('.', '-')
    return `claude-${family}-${normalizedVersion}`
  }

  return model
}

const usage = new Hono()

usage.use('*', Authenticated())

usage.get('/', async (c) => {
  const daysParam = c.req.query('days')
  const days = Math.min(Math.max(parseInt(daysParam || '7', 10) || 7, 1), 90)
  const globalParam = c.req.query('global') === 'true'
  // Only admins can request global view
  const user = isAuthMode() ? c.get('user' as never) as { id: string; role?: string } | undefined : undefined
  const globalView = globalParam && (!isAuthMode() || user?.role === 'admin')

  // Include today once. Starting at midnight keeps the inclusive endpoints
  // stable across the clock changes on a daylight-saving boundary.
  const today = startOfDay(new Date())
  const sinceDate = subDays(today, days - 1)
  const since = format(sinceDate, 'yyyyMMdd')
  const firstDay = format(sinceDate, 'yyyy-MM-dd')
  const lastDay = format(today, 'yyyy-MM-dd')

  // In auth mode, only load agents the user has access to (unless admin requests global view)
  let agents;
  if (isAuthMode() && !globalView) {
    const userId = getCurrentUserId(c)
    const rows = await db
      .select({ agentSlug: agentAcl.agentSlug })
      .from(agentAcl)
      .where(eq(agentAcl.userId, userId))
    agents = await catalog.getMany(rows.map((r) => r.agentSlug))
  } else {
    agents = await listAgents()
  }

  // Aggregate: date -> { totalCost, totalTokens, byAgent, byModel }
  const dateMap = new Map<string, {
    totalCost: number
    totalTokens: number
    byAgent: Map<string, UsageByAgent>
    byModel: Map<string, UsageByModel>
  }>()

  // Every agent at once: an actor bounds how many reads of its own process run together.
  const results = await Promise.all(
    agents.map(async (agent) => {
      try {
        const dailyData = await agent.usage.daily({ since })
        return { agent, dailyData }
      } catch {
        return null
      }
    })
  )

  let usageIncomplete = false
  let priceMissing = false
  for (const result of results) {
    if (!result) {
      usageIncomplete = true
      continue
    }
    const { agent, dailyData } = result
    usageIncomplete ||= dailyData.incomplete

    for (const day of dailyData.daily) {
      if (day.date < firstDay || day.date > lastDay) continue
      priceMissing ||= day.priceMissing
      let entry = dateMap.get(day.date)
      if (!entry) {
        entry = { totalCost: 0, totalTokens: 0, byAgent: new Map(), byModel: new Map() }
        dateMap.set(day.date, entry)
      }

      const dayTokens = day.inputTokens + day.outputTokens + day.cacheCreationTokens + day.cacheReadTokens
      entry.totalCost += day.totalCost
      entry.totalTokens += dayTokens

      const agentUsage = entry.byAgent.get(agent.slug) ?? {
        agentSlug: agent.slug, agentName: agent.name, cost: 0, totalTokens: 0,
      }
      agentUsage.cost += day.totalCost
      agentUsage.totalTokens += dayTokens
      if (day.priceMissing) agentUsage.priceMissing = true
      entry.byAgent.set(agent.slug, agentUsage)

      for (const mb of day.modelBreakdowns) {
        const model = normalizeModelName(mb.modelName)
        const modelUsage = entry.byModel.get(model) ?? { model, cost: 0, totalTokens: 0 }
        modelUsage.cost += mb.cost
        modelUsage.totalTokens += mb.inputTokens + mb.outputTokens + mb.cacheCreationTokens + mb.cacheReadTokens
        if (mb.priceMissing) modelUsage.priceMissing = true
        entry.byModel.set(model, modelUsage)
      }
    }
  }

  // Fill in missing dates with zero-cost entries
  for (let d = sinceDate; d <= today; d = addDays(d, 1)) {
    const dateStr = format(d, 'yyyy-MM-dd')
    if (!dateMap.has(dateStr)) {
      dateMap.set(dateStr, { totalCost: 0, totalTokens: 0, byAgent: new Map(), byModel: new Map() })
    }
  }

  const daily: DailyUsageEntry[] = Array.from(dateMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, data]) => ({
      date,
      totalCost: data.totalCost,
      totalTokens: data.totalTokens,
      byAgent: Array.from(data.byAgent.values()),
      byModel: Array.from(data.byModel.values()),
    }))

  const response: UsageResponse = { daily, usageIncomplete, priceMissing }
  return c.json(response)
})

export default usage
