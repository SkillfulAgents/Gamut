/**
 * The agent spend ledger: what each top-level turn cost, from the session cost
 * the session menu and Settings › Usage show (`loadSessionUsageTotals`).
 */
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm'
import { randomUUID } from 'crypto'
import { db } from '@shared/lib/db'
import { agentSpend } from '@shared/lib/db/schema'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { serializeByKey } from '@shared/lib/utils/keyed-queue'
import type { SessionStore } from '@shared/lib/agent-actor/session-store'
import type { z } from 'zod'
import type { agentBudgetSchema, SessionUsageTotals } from '@shared/lib/types/usage'

const DAY_MS = 86_400_000

/** Rolling windows, as the platform's spend caps (windows.ts). */
export const SPEND_WINDOWS = { day: DAY_MS, week: 7 * DAY_MS, '30d': 30 * DAY_MS } as const
export type SpendWindow = keyof typeof SPEND_WINDOWS
export type SpendByWindow = z.infer<typeof agentBudgetSchema>['spend']

const PRUNE_EVERY_MS = 60 * 60_000
let lastPruneAt = 0

/**
 * Records a session's spend from its cost as the session menu prices it, read at each turn's
 * start and end. The first read of a session only sets its baseline, so history from before
 * the ledger, a fork's copy or an import is not charged. Later reads charge the increase, so a
 * session's rows add up to the cost its menu shows. A lower cost means a message was removed:
 * the spend already recorded stays, and the baseline moves down so later spend counts in full.
 * A lower cost from an incomplete read is skipped.
 */
export function recordSessionSpend(store: SessionStore, sessionId: string, read: () => Promise<SessionUsageTotals>, now = Date.now): Promise<void> {
  return serializeByKey(`agent-spend:${store.slug}/${sessionId}`, async () => recordCost(store.slug, sessionId, await read(), now()))
}

async function recordCost(agentSlug: string, sessionId: string, { totalCost, usageIncomplete }: SessionUsageTotals, now: number): Promise<void> {
  const [previous] = await db.select({ sessionEstimatedCostUsd: agentSpend.sessionEstimatedCostUsd }).from(agentSpend)
    .where(and(eq(agentSpend.agentSlug, agentSlug), eq(agentSpend.sessionId, sessionId)))
    // Insertion order, not ended_at: a read in the same millisecond, or after the clock stepped back, is still the latest.
    .orderBy(desc(sql`rowid`)).limit(1)
  const baseline = previous?.sessionEstimatedCostUsd ?? totalCost
  if (previous && (totalCost === baseline || (totalCost < baseline && usageIncomplete))) return

  const estimatedCostUsd = Math.max(0, totalCost - baseline)
  await db.insert(agentSpend).values({ id: randomUUID(), agentSlug, sessionId, endedAt: new Date(now), estimatedCostUsd, sessionEstimatedCostUsd: totalCost })
  if (estimatedCostUsd > 0) globalFeed.publish({ type: 'agent_budget_changed', agentSlug })
  if (now - lastPruneAt >= PRUNE_EVERY_MS) {
    lastPruneAt = now
    await pruneLedger(now)
  }
}

/** Rows past the longest window go, except each session's latest, which holds its baseline. */
async function pruneLedger(now: number): Promise<void> {
  await db.delete(agentSpend).where(and(
    lt(agentSpend.endedAt, new Date(now - SPEND_WINDOWS['30d'])),
    sql`${agentSpend.id} not in (select id from (select id, row_number() over (partition by agent_slug, session_id order by rowid desc) as rn from agent_spend) where rn = 1)`,
  ))
}

/** The agent's spend in each rolling window. */
export async function spendByWindow(agentSlug: string, now = Date.now()): Promise<SpendByWindow> {
  const since = (window: SpendWindow) => now - SPEND_WINDOWS[window]
  const [row] = await db.select({
    day: sql<number>`coalesce(sum(case when ${agentSpend.endedAt} >= ${since('day')} then ${agentSpend.estimatedCostUsd} end), 0)`,
    week: sql<number>`coalesce(sum(case when ${agentSpend.endedAt} >= ${since('week')} then ${agentSpend.estimatedCostUsd} end), 0)`,
    '30d': sql<number>`coalesce(sum(${agentSpend.estimatedCostUsd}), 0)`,
  }).from(agentSpend).where(and(eq(agentSpend.agentSlug, agentSlug), gte(agentSpend.endedAt, new Date(since('30d')))))
  return row
}
