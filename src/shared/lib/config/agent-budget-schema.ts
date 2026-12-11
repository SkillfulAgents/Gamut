import { z } from 'zod'

const DAY_MS = 86_400_000

/** Rolling windows, as the platform's spend caps (windows.ts). */
export const SPEND_WINDOWS = { day: DAY_MS, week: 7 * DAY_MS, '30d': 30 * DAY_MS } as const
export type SpendWindow = keyof typeof SPEND_WINDOWS

/** A spend limit in whole cents. */
export const limitUsdSchema = z.number().finite().min(0.01).multipleOf(0.01)

/** One agent's spend limits in USD, by rolling window; a missing window has none. */
export const agentBudgetLimitsSchema = z.object({
  day: limitUsdSchema,
  week: limitUsdSchema,
  '30d': limitUsdSchema,
} satisfies Record<SpendWindow, z.ZodType>).partial()
export type AgentBudgetLimits = z.infer<typeof agentBudgetLimitsSchema>
/** The windows, shortest first. */
export const SPEND_WINDOW_IDS = agentBudgetLimitsSchema.keyof().options

/** PUT /api/agents/:id/budget body: a number sets the window's limit, null removes it. */
export const agentBudgetLimitPatchSchema = z.object({
  window: agentBudgetLimitsSchema.keyof(),
  limitUsd: limitUsdSchema.nullable(),
}).strict()
export type AgentBudgetLimitPatch = z.infer<typeof agentBudgetLimitPatchSchema>

/** A limit as people read it: whole dollars bare ("$20"), otherwise with cents ("$7.50"). */
export function formatLimitUsd(usd: number): string {
  return usd.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(usd) ? 0 : 2 })
}
