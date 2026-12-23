import { z } from 'zod'

// USD per million tokens. The proxy supplies the four common rates. Some
// direct providers also distinguish one-hour cache creation.
const rate = z.number().nonnegative()
const rateCardSchema = z.strictObject({
  input: rate,
  output: rate,
  cacheCreation: rate,
  cacheCreation1h: rate.optional(),
  cacheRead: rate,
})

const contextRateSchema = rateCardSchema.extend({
  thresholdTokens: z.int().positive(),
  thresholdInclusive: z.boolean().optional(),
  // During the Claude 4.6 beta the fast tier already included the full window.
  excludeFast: z.boolean().optional(),
})

const modelRateSchema = rateCardSchema.extend({
  longContext: contextRateSchema.optional(),
  speedMultipliers: z.strictObject({
    slow: z.number().positive().optional(),
    fast: z.number().positive().optional(),
  }).optional(),
})

const pricingEntrySchema = modelRateSchema.extend({
  historicalRates: z.array(modelRateSchema.extend({ before: z.iso.datetime() })).optional(),
})

export const modelPricingTableSchema = z.record(z.string().min(1), pricingEntrySchema)
export type RateCard = z.infer<typeof modelRateSchema>
export type ContextRateCard = z.infer<typeof contextRateSchema>
export type PricingEntry = z.infer<typeof pricingEntrySchema>
export type SpeedMultipliers = NonNullable<PricingEntry['speedMultipliers']>
