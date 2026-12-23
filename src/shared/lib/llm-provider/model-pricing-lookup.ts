import MODEL_PRICING from '../services/model-pricing.json'
import { modelPricingCandidates } from './model-pricing-ids'
import { modelPricingTableSchema, type PricingEntry, type RateCard, type SpeedMultipliers } from './model-pricing-schema'

const PRICING = modelPricingTableSchema.parse(MODEL_PRICING)

// The same Claude model has the same one-hour write rate on every connection.
// Fill it once for both the catalog and usage reporting, including older tiers.
for (const [id, entry] of Object.entries(PRICING)) {
  if (!id.startsWith('claude-')) continue
  for (const card of [entry, ...(entry.historicalRates ?? [])]) {
    card.cacheCreation1h ??= card.input * 2
    if (card.longContext) card.longContext.cacheCreation1h ??= card.longContext.input * 2
  }
}

// CCUsage v20.1.4 lists these deployments at exactly the base model's
// fast rate in all four buckets. A suffix alone is insufficient evidence,
// e.g. kimi-k3-fast has a different price from Platform's fast Kimi K3.
const FAST_DEPLOYMENTS = new Set([
  'gpt-5.4', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'grok-4.7',
  'claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-fable-5-2',
])

/** Only used as a fallback for a runtime name without its own card. */
export function fastDeploymentBase(id: string): string | undefined {
  for (const candidate of modelPricingCandidates(id)) {
    if (!candidate.endsWith('-fast')) continue
    const base = candidate.slice(0, -5)
    if (FAST_DEPLOYMENTS.has(base)) return base
  }
}

/** A transcript's id is arbitrary text, and `constructor` is not a rate card. */
export function builtinPricingId(id: string): string | undefined {
  return modelPricingCandidates(id).find((candidate) => Object.hasOwn(PRICING, candidate))
}

export function builtinRateCard(id: string): PricingEntry | undefined {
  const key = builtinPricingId(id)
  return key === undefined ? undefined : PRICING[key]
}

export function ratesForTimestamp(pricing: PricingEntry, timestampMs?: number): RateCard {
  if (timestampMs === undefined || !Number.isFinite(timestampMs)) return pricing

  let selected: { cutoffMs: number; rates: RateCard } | undefined
  for (const historical of pricing.historicalRates ?? []) {
    const cutoffMs = Date.parse(historical.before)
    // With multiple historical eras, the earliest cutoff after the row is the
    // applicable one: <2025 chooses the <2025 card, not a later <2026 card.
    if (
      Number.isFinite(cutoffMs) &&
      timestampMs < cutoffMs &&
      (selected === undefined || cutoffMs < selected.cutoffMs)
    ) {
      selected = { cutoffMs, rates: historical }
    }
  }
  if (!selected) return pricing
  // Historical cards inherit served tiers unless the multiplier also changed.
  return { speedMultipliers: pricing.speedMultipliers, ...selected.rates }
}

interface TokenRates {
  inputPerMtok: number
  outputPerMtok: number
  cacheCreationPerMtok?: number
  cacheCreation1hPerMtok?: number
  cacheReadPerMtok?: number
  speedMultipliers?: SpeedMultipliers
}

/**
 * True when `rates` restates a rate the built-in card has or had for `id`: every
 * field it sets, speed multipliers included, equals the current card or one of
 * its historical cards. Such a price is not a user override, so importing it
 * must not shadow the schedule. Anything it sets that the card does not say the
 * same way makes it a real override.
 */
export function restatesBuiltinRate(id: string, rates: TokenRates): boolean {
  const entry = builtinRateCard(id)
  if (!entry) return false
  return [entry, ...(entry.historicalRates ?? [])].some(
    (card) =>
      (!rates.speedMultipliers ||
        (rates.speedMultipliers.slow === (card.speedMultipliers ?? entry.speedMultipliers)?.slow &&
          rates.speedMultipliers.fast === (card.speedMultipliers ?? entry.speedMultipliers)?.fast)) &&
      rates.inputPerMtok === card.input &&
      rates.outputPerMtok === card.output &&
      (rates.cacheCreationPerMtok ?? card.cacheCreation) === card.cacheCreation &&
      (rates.cacheCreation1hPerMtok ?? card.cacheCreation1h) === card.cacheCreation1h &&
      (rates.cacheReadPerMtok ?? card.cacheRead) === card.cacheRead,
  )
}

/**
 * Display pricing for a catalog entry, seeded from model-pricing.json.
 * Provider-qualified and dated aliases resolve through the shared model IDs.
 * Returns undefined when the model has no known rate.
 *
 * Served-tier speed multipliers ride along so catalog entries seeded here
 * (e.g. Opus 4.8's 2x fast mode) bill speed rows correctly.
 */
export function pricingFor(
  id: string,
  at: Date = new Date(),
):
  | {
      inputPerMtok: number
      outputPerMtok: number
      cacheCreationPerMtok?: number
      cacheCreation1hPerMtok?: number
      cacheReadPerMtok?: number
      speedMultipliers?: SpeedMultipliers
    }
  | undefined {
  const entry = builtinRateCard(id)
  if (!entry) return undefined
  const rates = ratesForTimestamp(entry, at.getTime())
  return {
    inputPerMtok: rates.input,
    outputPerMtok: rates.output,
    cacheCreationPerMtok: rates.cacheCreation,
    ...(rates.cacheCreation1h !== undefined
      ? { cacheCreation1hPerMtok: rates.cacheCreation1h }
      : {}),
    cacheReadPerMtok: rates.cacheRead,
    ...(rates.speedMultipliers ? { speedMultipliers: rates.speedMultipliers } : {}),
  }
}
