import { getSettings } from '../config/settings'
import { findGlobalPrice } from '../llm-provider/global-pricing'
import { builtinPricingId, builtinRateCard, fastDeploymentBase, ratesForTimestamp } from '../llm-provider/model-pricing-lookup'
import type { ContextRateCard, PricingEntry, RateCard, SpeedMultipliers } from '../llm-provider/model-pricing-schema'
import type { GlobalModelPricing, ModelPricing } from '../llm-provider/global-pricing-schema'
import pLimit from 'p-limit'
import type { StoreFileOps } from '@shared/lib/agent-actor/types'
import { readChunkFor, streamLines } from '@shared/lib/agent-actor/jsonl-files'
import { WorkspaceFileError, workspaceBasename, workspaceDirname } from '@shared/lib/agent-actor/workspace-path'
import type { SessionUsageTotals } from '../types/usage'
import type { SessionMetadata } from '../types/agent'
import { dedupeSnapshots, type CountedUsage, type ParsedTokenUsage } from './usage-dedupe'
import { ResponseChains } from './usage-response-chain'
import {
  serverToolUseSchema,
  transcriptLinkSchema,
  parseUsageEntry,
  usageEntrySchema,
  type TokenUsage,
  type UsageEntry,
} from './usage-transcript-schema'

export interface ModelBreakdown {
  modelName: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  cost: number
  priceMissing?: boolean
}

export interface DailyUsageData {
  date: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalCost: number
  priceMissing: boolean
  modelBreakdowns: ModelBreakdown[]
}

export interface CommonLoadOptions {
  since?: string
  concurrency?: number
  loadStatus?: UsageLoadStatus
}

export interface UsageLoadStatus {
  incomplete: boolean
}

interface UsageSource {
  files: StoreFileOps
  /** Only consult the index when a transcript might have been copied by a fork. */
  loadForkMetadata?: () => Promise<Record<string, Pick<SessionMetadata, 'forkedFromSessionId'>>>
}

/** Every `.jsonl` at or below `dir` in the agent's workspace. */
interface LoadOptions extends CommonLoadOptions, UsageSource {
  dir: string
}

/** One session's transcript plus the transcripts beside it. */
interface SessionLoadOptions extends CommonLoadOptions, UsageSource {
  transcript: string
}

function cacheCreation1hRate(pricing: RateCard): number {
  return pricing.cacheCreation1h ?? pricing.cacheCreation
}

function deriveTierRate(tierRate: number, baseRate: number, replacementBaseRate: number): number {
  if (baseRate === 0) return tierRate === 0 ? 0 : tierRate
  return replacementBaseRate * (tierRate / baseRate)
}

function rebaseContextRateCard(
  tier: ContextRateCard,
  staticBase: PricingEntry,
  replacementBase: RateCard,
): ContextRateCard {
  return {
    thresholdTokens: tier.thresholdTokens,
    thresholdInclusive: tier.thresholdInclusive,
    input: deriveTierRate(tier.input, staticBase.input, replacementBase.input),
    output: deriveTierRate(tier.output, staticBase.output, replacementBase.output),
    cacheCreation: deriveTierRate(
      tier.cacheCreation,
      staticBase.cacheCreation,
      replacementBase.cacheCreation,
    ),
    cacheCreation1h: deriveTierRate(
      cacheCreation1hRate(tier),
      cacheCreation1hRate(staticBase),
      cacheCreation1hRate(replacementBase),
    ),
    cacheRead: deriveTierRate(tier.cacheRead, staticBase.cacheRead, replacementBase.cacheRead),
  }
}

function deriveInputRelatedRate(
  inputRate: number,
  staticPricing: PricingEntry | undefined,
  field: 'cacheCreation' | 'cacheCreation1h' | 'cacheRead',
): number {
  if (!staticPricing || staticPricing.input <= 0) {
    if (field === 'cacheRead') return inputRate * 0.1
    return field === 'cacheCreation1h' ? inputRate * 2 : inputRate
  }
  const staticRate =
    field === 'cacheCreation1h' ? cacheCreation1hRate(staticPricing) : staticPricing[field]
  return inputRate * (staticRate / staticPricing.input)
}

function rateCardFromOverride(
  override: ModelPricing,
  staticPricing: PricingEntry | undefined,
): PricingEntry {
  const input = override.inputPerMtok
  const output = override.outputPerMtok
  const cacheCreation =
    override.cacheCreationPerMtok ?? deriveInputRelatedRate(input, staticPricing, 'cacheCreation')
  const cacheCreation1h = override.cacheCreation1hPerMtok ?? (
    staticPricing && staticPricing.cacheCreation1h === undefined
      ? cacheCreation
      : deriveInputRelatedRate(input, staticPricing, 'cacheCreation1h')
  )
  const cacheRead =
    override.cacheReadPerMtok ?? deriveInputRelatedRate(input, staticPricing, 'cacheRead')
  const pricing: PricingEntry = {
    input,
    output,
    cacheCreation,
    cacheCreation1h,
    cacheRead,
  }

  // Global override multipliers win; fall back to the static table's (same
  // pattern as the cache rates above) so a pricing patch that only overrides
  // the per-Mtok rates keeps billing speed tiers correctly.
  const speedMultipliers = override.speedMultipliers ?? staticPricing?.speedMultipliers
  if (speedMultipliers) pricing.speedMultipliers = speedMultipliers

  if (override.longContextPriceCliff) {
    pricing.longContext = {
      thresholdTokens: override.longContextPriceCliff.thresholdTokens,
      thresholdInclusive: staticPricing?.longContext?.thresholdInclusive,
      input: input * override.longContextPriceCliff.inputMultiplier,
      output: output * override.longContextPriceCliff.outputMultiplier,
      cacheCreation: cacheCreation * override.longContextPriceCliff.inputMultiplier,
      cacheCreation1h: cacheCreation1h * override.longContextPriceCliff.inputMultiplier,
      cacheRead: cacheRead * override.longContextPriceCliff.inputMultiplier,
    }
  } else if (staticPricing?.longContext) {
    pricing.longContext = rebaseContextRateCard(staticPricing.longContext, staticPricing, pricing)
  }

  return pricing
}

interface ResolvedPrice {
  rates: PricingEntry
  // Some names already specify fast service. A price set on that
  // deployment itself already includes the premium.
  fastDeployment?: 'base' | 'included'
  searchRate?: number
}

function resolveRateCard(model: string, overrides: GlobalModelPricing): ResolvedPrice | null {
  const direct = builtinPricingId(model)
  const fast = direct ? undefined : fastDeploymentBase(model)
  const id = direct ?? fast
  const base = id ? builtinRateCard(id) : undefined
  const ownPrice = findGlobalPrice(model, overrides)
  const override = ownPrice ?? (fast ? findGlobalPrice(fast, overrides) : undefined)
  const rates = override ? rateCardFromOverride(override, base) : base
  if (!rates) return null

  // Mirrors hostedWebSearchUsage in the Platform proxy's service-pricing.ts.
  let searchRate: number | undefined
  if (id?.startsWith('grok-')) searchRate = 0.005
  else if (id?.startsWith('claude-') || id?.startsWith('gpt-')) searchRate = 0.01
  return {
    rates, searchRate,
    fastDeployment: fast ? (ownPrice ? 'included' : 'base') : undefined,
  }
}

function costFromRateCard(
  price: ResolvedPrice | null,
  inputTokens: number,
  outputTokens: number,
  cacheCreation5mTokens: number,
  cacheCreation1hTokens: number,
  cacheReadTokens: number,
  speed?: keyof SpeedMultipliers,
  timestampMs?: number,
): number {
  if (!price) return 0
  const { rates: pricing, fastDeployment } = price
  if (fastDeployment) speed = fastDeployment === 'base' ? 'fast' : undefined

  const baseRates = ratesForTimestamp(pricing, timestampMs)
  const contextTokens =
    inputTokens + cacheCreation5mTokens + cacheCreation1hTokens + cacheReadTokens

  // A dated tier (Claude's 1M beta) supersedes today's rules. GPT had
  // different base prices but kept the same long-context multipliers.
  const tier = baseRates.longContext ?? pricing.longContext
  let rates = baseRates
  if (tier && !(tier.excludeFast && speed === 'fast') && (tier.thresholdInclusive
    ? contextTokens >= tier.thresholdTokens
    : contextTokens > tier.thresholdTokens)) {
    rates = baseRates.longContext ?? rebaseContextRateCard(tier, pricing, baseRates)
  }

  const tokenCost =
    inputTokens * rates.input +
    outputTokens * rates.output +
    cacheCreation5mTokens * rates.cacheCreation +
    cacheCreation1hTokens * cacheCreation1hRate(rates) +
    cacheReadTokens * rates.cacheRead

  // Served-tier multiplier scales every token rate ON TOP of the base-vs-cliff
  // selection above — same composition as the platform's computeCost. A tier
  // with no configured multiplier bills standard (1x).
  const multiplier = (speed !== undefined ? baseRates.speedMultipliers?.[speed] : undefined) ?? 1

  return (multiplier * tokenCost) / 1_000_000
}

/** Calculate API-equivalent cost from the global price list and shared custom
 * rates. Provider identity and transcript costUSD never affect the estimate.
 * timestampMs selects the existing global historical rate schedule.
 */
export async function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  timestampMs: number = Date.now(),
): Promise<number> {
  const globalPricing = (await getSettings()).modelPricing ?? {}
  return costFromRateCard(
    resolveRateCard(model, globalPricing),
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    0,
    cacheReadTokens,
    undefined,
    timestampMs,
  )
}

// Transcripts sit at most a few folders below the transcripts directory; links are never listed.
const MAX_TRANSCRIPT_DEPTH = 16

interface TranscriptFile {
  path: string
  /** Only available when the report already needs a stat. */
  size?: number
}

// Several agents can each have ten streams open. Bound the buffer per stream.
const MAX_USAGE_CHUNK_BYTES = 256 * 1024

/**
 * Every `.jsonl` file under `dir`, one folder level at a time with up to
 * `concurrency` listings in flight: on a store where a listing is a network
 * round trip (a sleeping Cloudflare agent's saved workspace), a walk of one
 * folder after another costs a round trip per session folder in a row.
 */
async function findJsonlFiles(
  files: StoreFileOps, dir: string, concurrency: number, markIncomplete: () => void,
): Promise<TranscriptFile[]> {
  const results: TranscriptFile[] = []
  const limit = pLimit(concurrency)
  let level = [dir]
  for (let depth = 0; level.length > 0; depth++) {
    if (depth === MAX_TRANSCRIPT_DEPTH) {
      markIncomplete()
      break
    }
    const listings = await Promise.all(level.map((folder) => limit(async () => {
      try {
        return await files.list(folder)
      } catch (error) {
        // A missing root is normal for a session without subagents. A failed
        // listing below it must not discard other sessions at the same level.
        if (depth === 0) throw error
        markIncomplete()
        return []
      }
    })))
    level = []
    for (const entry of listings.flat()) {
      if (entry.kind === 'directory') level.push(entry.path)
      else if (entry.name.endsWith('.jsonl')) results.push({ path: entry.path })
    }
  }
  return results
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof WorkspaceFileError && error.code === 'not-found'
}

/** The owner of a subagent or workflow transcript is the parent session.
 * Imported Claude directories have an extra project name under projects/. */
function transcriptSessionId(path: string, root: string): string {
  const parts = path.slice(root ? root.length + 1 : 0).split('/')
  const first = workspaceBasename(root) === 'projects' ? 1 : 0
  const subagents = parts.indexOf('subagents', first + 1)
  if (subagents > first) return parts[subagents - 1]
  if (parts.length > first + 1) return parts[parts.length - 2]
  return parts[parts.length - 1].replace(/\.jsonl$/, '')
}

const OPEN_BRACE_BYTE = 0x7b
const CLOSE_BRACE_BYTE = 0x7d
const UNDERSCORE_BYTE = 0x5f
const BACKSLASH_BYTE = 0x5c
const USAGE_MARKER = Buffer.from('_tokens"')
const SEARCH_MARKER = Buffer.from('"web_search_requests"')
const PARENT_MARKER = Buffer.from('"parentUuid"')
const ESCAPE_MARKER = Buffer.from('\\u00')

function isAsciiWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)
}

function mayContainUsage(line: Buffer, tracking: boolean): boolean {
  // Both kinds of counters contain an underscore. Avoid searching a large
  // tool result for both strings when it has none.
  if (line.includes(UNDERSCORE_BYTE) && (line.includes(USAGE_MARKER) || line.includes(SEARCH_MARKER))) return true
  // A response without a request ID can continue across rows with no usage.
  if (tracking && line.includes(PARENT_MARKER)) return true

  // Escaped ASCII keys contain \u00. Tool output often has thousands of
  // escaped newlines, so check for the zero pair before matching each slash.
  const slash = line.indexOf(BACKSLASH_BYTE)
  return slash >= 0 && line.includes('00', slash) && line.includes(ESCAPE_MARKER, slash)
}

/**
 * Lightweight replacement for ccusage's loadDailyUsageData.
 * - Skips files modified before the report starts
 * - Limits concurrent file reads via pLimit
 * - Deduplicates streamed/replayed entries by message and request identity,
 *   retaining the richest total-token snapshot and preferring speed metadata
 * - Prices model usage and reported hosted searches at shared rates
 */
export async function loadDailyUsageData(
  options: LoadOptions | SessionLoadOptions,
): Promise<DailyUsageData[]> {
  const { since, concurrency = 10, loadStatus = { incomplete: false } } = options
  const markIncomplete = () => {
    loadStatus.incomplete = true
  }

  const { files: workspace } = options
  let files: TranscriptFile[]
  if ('transcript' in options) {
    // A session's primary transcript is <id>.jsonl. Current subagent/workflow
    // transcripts live below the adjacent <id>/ directory, so include those in
    // the session total without walking every other session for the agent.
    // Legacy Claude Code versions wrote unlinked agent-*.jsonl siblings; those
    // cannot be attributed safely, so exclude them and flag the result below.
    files = []
    let hasPrimaryTranscript = false
    try {
      const stat = await workspace.stat(options.transcript)
      if (stat?.kind === 'file') {
        files.push({ path: options.transcript, size: stat.size })
        hasPrimaryTranscript = true
      }
      // A newly-created session can exist before its transcript is written.
      else if (stat !== null) markIncomplete()
    } catch {
      markIncomplete()
    }

    const relatedDir = options.transcript.replace(/\.jsonl$/, '')
    try {
      files.push(...(await findJsonlFiles(workspace, relatedDir, concurrency, markIncomplete)))
    } catch (error) {
      // Most sessions have no nested transcripts.
      if (!isMissingPathError(error)) markIncomplete()
    }

    if (hasPrimaryTranscript) {
      try {
        const siblingEntries = await workspace.list(workspaceDirname(options.transcript))
        if (
          siblingEntries.some(
            (entry) =>
              entry.path !== options.transcript &&
              entry.kind === 'file' &&
              entry.name.startsWith('agent-') &&
              entry.name.endsWith('.jsonl'),
          )
        ) {
          markIncomplete()
        }
      } catch (error) {
        // Other failures mean we cannot rule out omitted data.
        if (!isMissingPathError(error)) markIncomplete()
      }
    }
  } else {
    try {
      files = await findJsonlFiles(workspace, options.dir, concurrency, markIncomplete)
    } catch (error) {
      if (!isMissingPathError(error)) markIncomplete()
      return []
    }
  }

  if (files.length === 0) return []

  const limit = pLimit(concurrency)
  let sinceDate: Date | null = null
  if (since) {
    // since format: "YYYYMMDD"
    const y = parseInt(since.substring(0, 4), 10)
    const m = parseInt(since.substring(4, 6), 10) - 1
    const d = parseInt(since.substring(6, 8), 10)
    sinceDate = new Date(y, m, d)

    // Use only mtime to select files. This keeps old history off the read
    // path, including imports that retained a pre-window modification time.
    const sinceMs = sinceDate.getTime()
    const recent = await Promise.all(files.map(file => limit(async () => {
      try {
        const stat = await workspace.stat(file.path)
        if (stat?.kind === 'file') {
          file.size = stat.size
          return stat.mtimeMs >= sinceMs
        }
      } catch {
        // Keep the totals from readable files and flag the incomplete scan.
      }
      markIncomplete()
      return false
    })))
    files = files.filter((_, i) => recent[i])
    if (files.length === 0) return []
  }

  // Read shared custom prices once per load and cache each model rate card.
  const globalPricing = (await getSettings()).modelPricing ?? {}
  const rateCardByModel = new Map<string, ResolvedPrice | null>()
  const resolveRateCardForLoad = (model: string): ResolvedPrice | null => {
    const cached = rateCardByModel.get(model)
    if (cached !== undefined) return cached
    const rateCard = resolveRateCard(model, globalPricing)
    rateCardByModel.set(model, rateCard)
    return rateCard
  }

  const countedByKey = new Map<string, CountedUsage[]>()
  const unkeyedUsages: CountedUsage[] = []
  let hasForeignSession = false
  const forkSources = new Map<string, string>()
  const dateMap = new Map<
    string,
    {
      inputTokens: number
      outputTokens: number
      cacheCreationTokens: number
      cacheReadTokens: number
      totalCost: number
      priceMissing: boolean
      models: Map<string, Omit<ModelBreakdown, 'modelName'>>
    }
  >()

  const root = 'transcript' in options ? workspaceDirname(options.transcript) : options.dir
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  await Promise.all(files.map(({ path, size }, order) => limit(async () => {
    const visit = createUsageReader(transcriptSessionId(path, root), order, retainUsage, markIncomplete)
    try {
      // Use the size only to choose the read buffer. Always stream through
      // EOF so an append after the stat still reaches the report.
      const chunkBytes = size === undefined ? undefined : Math.min(readChunkFor(size), MAX_USAGE_CHUNK_BYTES)
      for await (const line of streamLines(workspace, path, undefined, undefined, chunkBytes)) visit(line)
    } catch {
      markIncomplete()
    }
  })))

  function retainUsage(key: string | undefined, candidate: CountedUsage) {
    hasForeignSession ||= candidate.sessionId !== candidate.pathSession
    if (!key) {
      unkeyedUsages.push(candidate)
      return
    }
    const bucket = countedByKey.get(key)
    if (bucket) bucket.push(candidate)
    else countedByKey.set(key, [candidate])
  }

  function addUsage(map: typeof dateMap, usage: CountedUsage) {
    // Deduplicate before filtering. A replay dated today can belong to
    // yesterday's request and must never move the bill into today's window.
    if (sinceDate && usage.timestampMs < sinceDate.getTime()) return
    const { date, model, inputTokens, outputTokens, cacheReadTokens, webSearchRequests } = usage
    const cacheCreationTokens = usage.cacheCreation5mTokens + usage.cacheCreation1hTokens
    // Platform meters hosted searches separately. Neither the context tier
    // nor the serving speed changes the service charge.
    const rateCard = resolveRateCardForLoad(model)
    const searchRate = webSearchRequests ? rateCard?.searchRate : 0
    const tokenCost = costFromRateCard(
      rateCard, inputTokens, outputTokens, usage.cacheCreation5mTokens, usage.cacheCreation1hTokens,
      cacheReadTokens, usage.speed, usage.timestampMs,
    )
    const cost = tokenCost + webSearchRequests * (searchRate ?? 0)
    const priceMissing = rateCard === null || searchRate === undefined
    let day = map.get(date)
    if (!day) {
      day = {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalCost: 0,
        priceMissing: false,
        models: new Map(),
      }
      map.set(date, day)
    }

    day.inputTokens += inputTokens
    day.outputTokens += outputTokens
    day.cacheCreationTokens += cacheCreationTokens
    day.cacheReadTokens += cacheReadTokens
    day.totalCost += cost
    day.priceMissing ||= priceMissing

    let modelData = day.models.get(model)
    if (!modelData) {
      modelData = {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        cost: 0,
      }
      day.models.set(model, modelData)
    }

    modelData.inputTokens += inputTokens
    modelData.outputTokens += outputTokens
    modelData.cacheCreationTokens += cacheCreationTokens
    modelData.cacheReadTokens += cacheReadTokens
    modelData.cost += cost
    if (priceMissing) modelData.priceMissing = true
  }

  if (hasForeignSession && options.loadForkMetadata) {
    try {
      for (const [id, meta] of Object.entries(await options.loadForkMetadata())) {
        if (meta.forkedFromSessionId) forkSources.set(id, meta.forkedFromSessionId)
      }
    } catch {
      markIncomplete()
    }
  }
  // The SDK stamps the primary fork rows. Gamut also copies workflow and
  // subagent files verbatim. Require the host's provenance before dropping
  // a foreign session id, since imports can also have different filenames.
  function ownUsage(row: CountedUsage) {
    return row.pathSession === row.sessionId || forkSources.get(row.pathSession) !== row.sessionId
  }
  for (const usage of unkeyedUsages) {
    if (ownUsage(usage)) addUsage(dateMap, usage)
  }
  for (const bucket of countedByKey.values()) {
    const own = forkSources.size ? bucket.filter(ownUsage) : bucket
    for (const usage of dedupeSnapshots(own)) addUsage(dateMap, usage)
  }

  // Convert to output format
  const results: DailyUsageData[] = []
  for (const [date, day] of dateMap) {
    // Round only after summing to suppress floating-point noise below any
    // visible precision. Leave the individual requests at full precision.
    const round = (n: number) => Math.round(n * 1e10) / 1e10
    const modelBreakdowns: ModelBreakdown[] = []
    for (const [modelName, data] of day.models) {
      modelBreakdowns.push({ modelName, ...data, cost: round(data.cost) })
    }

    results.push({
      date,
      inputTokens: day.inputTokens,
      outputTokens: day.outputTokens,
      cacheCreationTokens: day.cacheCreationTokens,
      cacheReadTokens: day.cacheReadTokens,
      totalCost: round(day.totalCost),
      priceMissing: day.priceMissing,
      modelBreakdowns,
    })
  }

  // Sort by date descending (newest first, matching ccusage)
  results.sort((a, b) => b.date.localeCompare(a.date))
  return results
}

/** Follow response chains within one transcript. Requests can be duplicated
 * across files, so send their usage to the report for reconciliation. */
function createUsageReader(
  pathSession: string,
  fileOrder: number,
  retainUsage: (key: string | undefined, row: CountedUsage) => void,
  markIncomplete: () => void,
) {
  const chains = new ResponseChains()
  return processLine

  function processLine(line: Buffer) {
    // Some exported JSONL files have a UTF-8 byte order mark.
    if (line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) line = line.subarray(3)
    let start = 0
    let end = line.length
    while (start < end && isAsciiWhitespaceByte(line[start])) start++
    while (end > start && isAsciiWhitespaceByte(line[end - 1])) end--
    if (start === end) return
    if (line[start] !== OPEN_BRACE_BYTE || line[end - 1] !== CLOSE_BRACE_BYTE) {
      markIncomplete()
      return
    }

    if (!mayContainUsage(line, chains.tracking)) return

    let entry: UsageEntry
    let sessionId: string
    try {
      // The common response needs only one schema parse. Inspect the
      // envelope first for fork copies, progress wrappers and parent links.
      const value = JSON.parse(line.toString('utf8'))
      if (value?.message?.usage != null && !value.forkedFrom) {
        entry = usageEntrySchema.parse(value)
        sessionId = entry.sessionId ?? pathSession
      } else {
        const row = transcriptLinkSchema.parse(value)
        sessionId = row.sessionId ?? pathSession
        // A fork contains earlier requests with new UUIDs. They were billed
        // to the source even if its transcript has since been deleted (#2744).
        const source = row.forkedFrom?.sessionId
        if (source && source !== sessionId) return
        const parsed = parseUsageEntry(value, row)
        if (!parsed?.message?.usage) {
          if (chains.tracking) chains.link(row, sessionId)
          return
        }
        entry = parsed
      }
    } catch {
      markIncomplete()
      return
    }

    const usage = entry.message?.usage
    if (!usage) return
    if (!entry.timestamp) {
      markIncomplete()
      return
    }
    const ts = new Date(entry.timestamp)
    if (Number.isNaN(ts.getTime())) {
      markIncomplete()
      return
    }
    const iterations = usage.iterations ?? []
    const messages = mainIterations(iterations)
    const mainUsage = parseTokenUsage(usage, messages)
    if (!mainUsage) return
    // Auto-compaction can leave billed-looking advisor rows on a zeroed copy.
    if (!hasAnyTokens(mainUsage) && messages.some(reportsTokens)) return

    const msgId = entry.message?.id
    const responseId = chains.block(
      entry, sessionId, mainUsage.inputTokens,
      mainUsage.cacheCreation5mTokens + mainUsage.cacheCreation1hTokens, mainUsage.cacheReadTokens,
    )
    const identity = {
      date: `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}-${String(ts.getDate()).padStart(2, '0')}`,
      timestampMs: ts.getTime(),
      sessionId, pathSession, responseId, fileOrder,
      hasProvenance: Boolean(entry.sessionId || entry.uuid || entry.parentUuid),
      requestId: entry.requestId, isSidechain: entry.isSidechain === true,
    }
    if (hasAnyTokens(mainUsage) || mainUsage.webSearchRequests) {
      retainUsage(msgId && `message:${msgId}`, {
        ...mainUsage, ...identity, model: entry.message?.model ?? 'unknown', recordsCost: entry.costUSD != null,
      })
    }

    // Each valid advisor is billed separately. Ordinary message iterations
    // only describe the main response, including its cache durations.
    let advisorOrdinal = 0
    for (const iteration of iterations) {
      if (iteration?.type !== 'advisor_message') continue
      const model = iteration.model || entry.advisorModel
      if (!model) {
        markIncomplete()
        continue
      }
      const advisorUsage = parseTokenUsage(iteration, mainIterations(iteration.iterations ?? []))
      if (!advisorUsage) continue
      const ordinal = advisorOrdinal++
      if (!hasAnyTokens(advisorUsage) && !advisorUsage.webSearchRequests) continue
      retainUsage(msgId && `advisor:${msgId}:${ordinal}`, {
        ...advisorUsage, ...identity, model, recordsCost: false,
      })
    }
  }

  function mainIterations(iterations: ((TokenUsage & { type?: string }) | null)[]) {
    const messages: TokenUsage[] = []
    for (const item of iterations) {
      if (item === null || 'damaged' in item) markIncomplete()
      if (item?.type === 'message') messages.push(item)
    }
    return messages
  }

  function reportsTokens(usage: TokenUsage): boolean {
    return Boolean(
      usage.input_tokens || usage.output_tokens || usage.cache_read_input_tokens ||
      usage.cache_creation_input_tokens || usage.cache_creation?.ephemeral_5m_input_tokens ||
      usage.cache_creation?.ephemeral_1h_input_tokens,
    )
  }

  function parseTokenUsage(usage: TokenUsage, messages: TokenUsage[]): ParsedTokenUsage | null {
    // On advisor turns the parent split can describe just the first iteration.
    // Only sum splits if every main-model iteration has one (ccusage #2085).
    let short = usage.cache_creation?.ephemeral_5m_input_tokens ?? 0
    let long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
    const completeSplits = messages.length > 0 && messages.every((item) => item.cache_creation)
    if (completeSplits) {
      short = 0
      long = 0
      for (const item of messages) {
        short += item.cache_creation?.ephemeral_5m_input_tokens ?? 0
        long += item.cache_creation?.ephemeral_1h_input_tokens ?? 0
      }
    }

    // The SDK pads translated GPT replies with zero TTLs even when the final
    // usage delta reports writes. A present aggregate (including zero) is the
    // count. The split only identifies the 1h share of that count.
    const writes = usage.cache_creation_input_tokens ?? (short + long)
    const cacheCreation1hTokens = Math.min(long, writes)
    const inputTokens = usage.input_tokens ?? 0
    const outputTokens = usage.output_tokens ?? 0
    const cacheReadTokens = usage.cache_read_input_tokens ?? 0
    if (!Number.isSafeInteger(writes + inputTokens + outputTokens + cacheReadTokens)) {
      markIncomplete()
      return null
    }

    let webSearchRequests = 0
    if (usage.server_tool_use != null) {
      const tools = serverToolUseSchema.safeParse(usage.server_tool_use)
      if (tools.success) webSearchRequests = tools.data.web_search_requests ?? 0
      else markIncomplete()
    }

    return {
      inputTokens,
      outputTokens,
      cacheCreation5mTokens: writes - cacheCreation1hTokens,
      cacheCreation1hTokens,
      cacheReadTokens,
      webSearchRequests,
      // A zero-padded split supplies no duration information for real writes.
      hasCacheSplit: short > 0 || long > 0,
      speed: usage.speed === 'slow' || usage.speed === 'fast' ? usage.speed : undefined,
      hasSpeedMetadata: usage.speed === 'slow' || usage.speed === 'fast' || usage.speed === 'standard',
    }
  }

  function hasAnyTokens(usage: ParsedTokenUsage): boolean {
    return (
      usage.inputTokens !== 0 ||
      usage.outputTokens !== 0 ||
      usage.cacheCreation5mTokens !== 0 ||
      usage.cacheCreation1hTokens !== 0 ||
      usage.cacheReadTokens !== 0
    )
  }
}

/**
 * Calculate all-time usage for one session on demand.
 *
 * This intentionally performs no caching: callers use it for ad-hoc views and
 * should receive a fresh total when a session is still accumulating messages.
 */
export async function loadSessionUsageTotals(
  options: UsageSource & { transcript: string },
): Promise<SessionUsageTotals> {
  const loadStatus: UsageLoadStatus = { incomplete: false }
  const daily = await loadDailyUsageData({ ...options, loadStatus })

  const totals = daily.reduce<SessionUsageTotals>(
    (sum, day) => ({
      totalCost: sum.totalCost + day.totalCost,
      totalTokens:
        sum.totalTokens +
        day.inputTokens +
        day.outputTokens +
        day.cacheCreationTokens +
        day.cacheReadTokens,
      priceMissing: sum.priceMissing || day.priceMissing,
      usageIncomplete: sum.usageIncomplete,
    }),
    { totalCost: 0, totalTokens: 0, priceMissing: false, usageIncomplete: false },
  )

  return {
    ...totals,
    totalCost: Math.round(totals.totalCost * 1e10) / 1e10,
    usageIncomplete: loadStatus.incomplete,
  }
}
