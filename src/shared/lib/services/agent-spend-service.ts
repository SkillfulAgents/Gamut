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
import type { AppSettings } from '@shared/lib/config/settings'
import { MessageNotAcceptedError } from '@shared/lib/container/message-dispatch-error'
import { AgentSpendLimitError } from '@shared/lib/agent-runtime-errors/agent-spend-limit/agent-spend-limit-error'
import { formatDollars } from '@shared/lib/utils/format-dollars'
import { SPEND_WINDOW_IDS, SPEND_WINDOWS, type SpendWindow } from '@shared/lib/config/agent-budget-schema'
import type { SessionStore } from '@shared/lib/agent-actor/session-store'
import { agents } from '@shared/lib/agent-actor/agent-catalog'
import type { z } from 'zod'
import type { agentBudgetSchema, SessionUsageTotals } from '@shared/lib/types/usage'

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
  return serializeByKey(spendKey(store, sessionId), async () => recordCost(store.slug, sessionId, await read(), now()))
}

/**
 * Runs a change that lowers the session's cost (a removal from history) between two reads, in
 * the session's read order. Spend before it stays, and spend after it, mid-turn too, counts in full.
 */
export function recordSessionSpendAround<T>(store: SessionStore, sessionId: string, read: () => Promise<SessionUsageTotals>, change: () => Promise<T>, now = Date.now): Promise<T> {
  const record = async () => {
    try {
      await recordCost(store.slug, sessionId, await read(), now())
    } catch (error) {
      console.error('[agent-spend] Failed to record spend around a removal:', error)
    }
  }
  return serializeByKey(spendKey(store, sessionId), async () => {
    await record()
    const result = await change()
    await record()
    return result
  })
}

const spendKey = (store: SessionStore, sessionId: string) => `agent-spend:${store.slug}/${sessionId}`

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

// Longest first: when several limits are reached, the longest takes longest to clear.
const BINDING_ORDER = SPEND_WINDOW_IDS.toReversed()
const WINDOW_SPANS: Record<SpendWindow, string> = { day: 'day', week: '7 days', '30d': '30 days' }

/**
 * Refuses a new turn when the agent's spend in any window is at or over its limit there.
 * A spend read that fails refuses as unavailable, so a retry can still run it: the gate never fails open.
 */
export async function assertWithinBudget(
  settings: Pick<AppSettings, 'agentBudgetLimits'>,
  agentSlug: string,
  now = Date.now(),
): Promise<void> {
  const limits = Object.hasOwn(settings.agentBudgetLimits ?? {}, agentSlug) ? settings.agentBudgetLimits?.[agentSlug] : undefined
  if (!limits || Object.keys(limits).length === 0) return
  let spend: SpendByWindow
  try {
    spend = await spendByWindow(agentSlug, now)
  } catch (error) {
    throw new MessageNotAcceptedError('unavailable', error instanceof Error ? error.message : 'Spend unavailable', { cause: error })
  }
  for (const window of BINDING_ORDER) {
    const limit = limits[window]
    if (limit === undefined || spend[window] < limit) continue
    // The name only words the refusal: a failed lookup still refuses, by slug.
    const name = (await agents.get(agentSlug).catch(() => null))?.name || agentSlug
    const sentence = `${name} reached its ${formatDollars(limit)}/${window} budget. It can run again once its spend over the last ${WINDOW_SPANS[window]} drops below ${formatDollars(limit)}, or an owner or admin raises the limit.`
    throw new MessageNotAcceptedError('rejected', sentence, { cause: new AgentSpendLimitError(sentence) })
  }
}
