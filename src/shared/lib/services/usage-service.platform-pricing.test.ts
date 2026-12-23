import { describe, expect, it, vi } from 'vitest'
import { InMemoryFileOps } from '../agent-actor/testing/in-memory-file-ops'
import { PLATFORM_CATALOG } from '../llm-provider/builtin-catalogs'
import MODEL_PRICING from './model-pricing.json'
import { isCcusage2013, referenceRows } from './testing/ccusage-reference'
import { loadDailyUsageData, loadSessionUsageTotals } from './usage-service'
import { usageEntrySchema } from './usage-transcript-schema'

vi.mock('../config/settings', () => ({ getSettings: async () => ({}) }))

// Independent controls from Platform proxy eb990870 (2026-12-23). Do not
// derive the expected amounts from our catalog, pricing JSON or calculator.
// USD per million fresh input, output, cache writes and cache hits, then the
// fast and slow multipliers when supported. Opus 4.6 retains its old fast rate.
type Rates = [input: number, output: number, write: number, read: number, fast?: number, slow?: number]
const prices: Record<string, Rates> = {
  'claude-haiku-4-5': [1, 5, 1.25, 0.1],
  'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.01],
  'claude-sonnet-4-6': [3, 15, 3.75, 0.3],
  'claude-sonnet-5': [2, 10, 2.5, 0.2],
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1],
  'claude-sonnet-5-6': [2, 10, 2.5, 0.1],
  'claude-opus-4-6': [5, 25, 6.25, 0.5, 6],
  'claude-opus-4-7': [5, 25, 6.25, 0.5, 2],
  'claude-opus-4-8': [5, 25, 6.25, 0.5, 2],
  'claude-opus-5': [5, 25, 6.25, 0.5, 2],
  'claude-opus-5-5': [4, 20, 5, 0.2, 2],
  'claude-opus-5-6': [4, 20, 5, 0.2],
  'claude-fable-5': [10, 50, 12.5, 1],
  'claude-fable-5-1': [10, 50, 12.5, 0.25],
  'claude-fable-5-2': [8, 40, 10, 0.2, 2],
  'claude-mythos-5': [10, 50, 12.5, 1],
  'gpt-5.4': [2.5, 15, 2.5, 0.25, 2, 0.5],
  'gpt-5.5': [5, 30, 5, 0.5, 2.5, 0.5],
  'gpt-5.6': [5, 30, 6.25, 0.5, 2, 0.5],
  'gpt-5.6-sol': [4, 20, 5, 0.4, 2, 0.5],
  'gpt-5.6-terra': [2, 12, 2.5, 0.2, 2, 0.5],
  'gpt-5.6-luna': [0.2, 1.2, 0.25, 0.02, 2, 0.5],
  'gpt-6-sol': [2, 10, 2.5, 0.2, 2, 0.5],
  'gpt-6-luna': [0.1, 0.5, 0.125, 0.01, 2, 0.5],
  'gpt-6-astra': [10, 50, 12.5, 1, 2, 0.5],
  'gpt-6.1-sol': [2, 10, 2.5, 0.1, 2, 0.5],
  'gpt-6.1-terra': [1, 5, 1.25, 0.05, 2, 0.5],
  'gpt-6.2-sol': [2, 10, 2.5, 0.1, 2],
  'gpt-6.2-astra': [8, 40, 10, 0.4, 2],
  'gpt-6.3-astra': [8, 40, 10, 0.4, 2],
  'grok-4.5': [2, 6, 2, 0.3, 2],
  'grok-4.6': [2, 6, 2, 0.5, 2],
  'grok-4.7': [2, 6, 2, 0.5, 2],
  'deepseek-v4.1-flash': [0.15, 0.6, 0.15, 0.003],
  'glm-5.2': [1.4, 4.4, 1.4, 0.14],
  'glm-5.3': [1.4, 4.4, 1.4, 0.26],
  'glm-5.3-flash': [0.15, 0.5, 0.15, 0.029],
  'kimi-k2.6': [0.95, 4, 0.95, 0.16],
  'kimi-k2.7-code': [0.95, 4, 0.95, 0.19],
  'kimi-k3': [3, 15, 3, 0.3, 1.5],
  'kimi-k3.1-pro': [2, 10, 2, 0.2],
  'minimax-m3.1-flash': [0.15, 0.6, 0.15, 0.015],
  'muse-spark-1.1': [1.25, 4.25, 1.25, 0.15],
  'muse-spark-1.2': [1.25, 4.25, 1.25, 0.15],
  'muse-spark-1.2-contributor': [0.1, 0.2, 0.1, 0.002],
  'muse-spark-1.3': [1.25, 4.25, 1.25, 0.15],
  'muse-spark-1.3-contributor': [0.1, 0.2, 0.1, 0.002],
  'muse-wonder-1.0': [4, 20, 4, 0.2],
  'muse-ember-1.0': [0.1, 0.5, 0.1, 0.004],
  'gemini-4-argon': [4, 20, 4, 0.2],
  'gemini-4-carbon': [4, 20, 4, 0.2],
  'gemini-4-hydrogen': [1.5, 7.5, 1.5, 0.075],
  'gemini-4-neon': [3, 15, 3, 0.15],
}

type Prompt = [fresh: number, writes: number, reads: number]
type Speed = 'standard' | 'slow' | 'fast'

// Use the first *billable* size for every tier, including Grok's inclusive
// boundary. The output count may cross the limit but must never select a tier.
function premium(model: string): [number, number, number] | undefined {
  if (model.startsWith('gpt-')) return [272_001, 2, 1.5]
  if (model.startsWith('grok-')) return [200_000, 2, 2]
  if (model === 'claude-haiku-5-5') return [100_001, 5, 5]
  if (model === 'muse-ember-1.0') return [200_001, 3, 3]
}

async function checkRequest(
  model: string, [input, output, write, read, fast = 1, slow = 1]: Rates,
  [fresh, writes, reads]: Prompt, speed: Speed, time = '2026-12-23T12:00:00Z',
) {
  const prompt = fresh + writes + reads
  const [start, inputFactor, outputFactor] = premium(model) ?? [Infinity, 1, 1]
  const search = model.startsWith('grok-') ? 0.005 : /^(claude|gpt)-/.test(model) ? 0.01 : 0
  const searches = search ? 2 : 0
  const generated = 209
  const promptCost = (fresh * input + writes * write + reads * read) * (prompt >= start ? inputFactor : 1)
  const outputCost = generated * output * (prompt >= start ? outputFactor : 1)
  const factor = { fast, slow, standard: 1 }[speed]
  const expected = (promptCost + outputCost) * factor / 1e6 + searches * search
  const hourly = model.startsWith('claude-') ? Math.floor(writes / 2) : 0
  await checkReports(model, [fresh, writes, reads], generated, speed, searches, hourly, expected, time)
}

async function checkReports(
  model: string, [fresh, writes, reads]: Prompt, generated: number, speed: Speed,
  searches: number, hourly: number, expected: number, time: string,
) {
  const files = new InMemoryFileOps()
  const row = usageEntrySchema.parse({
    timestamp: time, requestId: 'req', message: { id: 'msg', model, usage: {
      input_tokens: fresh, output_tokens: generated,
      cache_creation_input_tokens: writes, cache_read_input_tokens: reads,
      // Reproduce the SDK's zero padding on translated messages. Platform
      // charges its regular write rate for positive Claude hourly splits too.
      cache_creation: {
        ephemeral_5m_input_tokens: model.startsWith('claude-') ? writes - hourly : 0,
        ephemeral_1h_input_tokens: hourly,
      },
      server_tool_use: { web_search_requests: searches }, speed,
    } },
  })
  await files.write('logs/session.jsonl', Buffer.from(JSON.stringify(row) + '\n'))
  const options = { files, loadUsageMetadata: async () => ({ session: { platformHourlyCacheIds: hourly ? ['msg'] : [] } }) }
  const context = JSON.stringify({ model, time, speed, fresh, writes, reads })
  const result = await loadDailyUsageData({ ...options, dir: 'logs' })
  expect(result, context).toMatchObject([{
    inputTokens: fresh, outputTokens: generated, cacheCreationTokens: writes, cacheReadTokens: reads,
    totalCost: expect.closeTo(expected, 9), priceMissing: false,
    modelBreakdowns: [{ modelName: model, cost: expect.closeTo(expected, 9) }],
  }])
  expect(await loadSessionUsageTotals({ ...options, transcript: 'logs/session.jsonl' }), context).toEqual({
    totalTokens: fresh + writes + reads + generated, totalCost: expect.closeTo(expected, 9),
    usageIncomplete: false, priceMissing: false,
  })
}

// Counters from successful synthetic Platform requests on 2026-12-23. The
// last column is the dollar equivalent of the proxy's inference and search
// billing events. These checks need neither a live key nor a proxy checkout.
type Sample = [
  model: string, prompt: Prompt, output: number, speed: Speed, searches: number, hourlyWrites: number, usd: number,
]
const samples: Sample[] = [
  ['gpt-6.1-terra', [15, 0, 0], 5, 'standard', 0, 0, 0.00004],
  ['claude-haiku-5-5', [24, 0, 0], 4, 'standard', 0, 0, 0.0000044],
  ['gemini-4-hydrogen', [43, 0, 0], 24, 'standard', 0, 0, 0.0002445],
  ['muse-ember-1.0', [19, 0, 0], 102, 'standard', 0, 0, 0.0000529],
  ['gpt-6-luna', [3, 4_088, 0], 5, 'standard', 0, 0, 0.0005138],
  ['gpt-6-luna', [3, 0, 4_088], 5, 'standard', 0, 0, 0.00004368],
  ['claude-haiku-5-5', [22, 6_115, 0], 4, 'standard', 0, 0, 0.000768575],
  ['gemini-4-carbon', [4_880, 0, 0], 2, 'standard', 0, 0, 0.01956],
  ['muse-spark-1.3', [4_385, 0, 0], 128, 'standard', 0, 0, 0.00602525],
  ['grok-4.7', [4_183, 0, 1_152], 61, 'standard', 0, 0, 0.009308],
  ['glm-5.3-flash', [4_153, 0, 0], 25, 'standard', 0, 0, 0.00063545],
  ['kimi-k3.1-pro', [4_113, 0, 0], 42, 'standard', 0, 0, 0.008646],
  ['minimax-m3.1-flash', [4_275, 0, 0], 3, 'standard', 0, 0, 0.00064305],
  ['deepseek-v4.1-flash', [4_112, 0, 0], 3, 'standard', 0, 0, 0.0006186],
  ['gpt-6.1-terra', [4_147, 4_460, 0], 50, 'fast', 1, 0, 0.029944],
  ['grok-4.7', [5_588, 0, 4_352], 189, 'fast', 2, 0, 0.038972],
  ['gpt-6-luna', [3, 293_027, 0], 32, 'standard', 0, 0, 0.07328135],
  ['kimi-k3', [30, 0, 0], 80, 'fast', 0, 0, 0.001935],
  ['claude-haiku-5-5', [22, 6_850, 0], 4, 'standard', 0, 6_850, 0.00086045],
  ['gpt-6.1-terra', [15, 0, 0], 5, 'slow', 0, 0, 0.00002],
]

describe('Platform billing controls', () => {
  it.each(samples)('replays %s sample %# against the Platform billing amount', async (...sample) => {
    await checkReports(...sample, '2026-12-23T12:00:00Z')
  })

  it('has independent rates for every picker model, including its advertised speeds', () => {
    for (const { id, supportedSpeeds } of PLATFORM_CATALOG) {
      expect(prices, id).toHaveProperty([id])
      if (supportedSpeeds?.includes('fast')) expect(prices[id][4], id).toBeDefined()
      if (supportedSpeeds?.includes('slow')) expect(prices[id][5], id).toBeDefined()
    }
  })

  it.each(Object.keys(prices))('%s prices each bucket, tier, speed and hosted search in both reports', async (id) => {
    const [boundary] = premium(id) ?? [272_001]
    const prompts: Prompt[] = [[17, 23, 31]]
    for (const size of [boundary - 2, boundary - 1, boundary, boundary + 1]) {
      prompts.push([size, 0, 0], [3, size - 13, 10], [3, 0, size - 3])
    }
    for (const speed of ['standard', 'slow', 'fast'] as const) {
      for (const prompt of prompts) await checkRequest(id, prices[id], prompt, speed)
    }
  })

  const eras: [model: string, boundary: string, before: Rates, after?: Rates][] = [
    ['claude-opus-4-7', '2026-07-15T20:23:08Z', [5, 25, 6.25, 0.5, 6]],
    ['claude-sonnet-5-5', '2026-10-07T20:03:29Z', [2, 10, 2.5, 0.2]],
    ['gpt-5.6', '2026-07-30T19:56:04Z', [5, 30, 5, 0.5, 2, 0.5]],
    ['gpt-5.6-luna', '2026-07-30T19:56:04Z', [1, 6, 1, 0.1, 2, 0.5]],
    ['gpt-5.6-terra', '2026-07-30T19:56:04Z', [2.5, 15, 2.5, 0.25, 2, 0.5]],
    ['gpt-5.6-sol', '2026-07-30T19:56:04Z', [5, 30, 5, 0.5, 2, 0.5], [5, 30, 6.25, 0.5, 2, 0.5]],
    ['gpt-5.6-sol', '2026-10-13T19:10:24Z', [5, 30, 6.25, 0.5, 2, 0.5]],
    ['gemini-4-argon', '2026-12-01T17:53:11Z', [2, 10, 2, 0.1]],
    ['gemini-4-carbon', '2026-12-01T17:53:11Z', [2, 10, 2, 0.1]],
    ['glm-5.3-flash', '2026-08-31T16:27:17Z', [0.15, 0.5, 0.15, 0.03]],
    ['deepseek-v4.1-flash', '2026-10-19T00:17:56Z', [0.22, 0.66, 0.22, 0.007], [0.3, 1.2, 0.3, 0.006]],
    ['deepseek-v4.1-flash', '2026-12-16T21:36:55Z', [0.3, 1.2, 0.3, 0.006]],
  ]

  it.each(eras)('%s prices both sides of the %s change to the millisecond', async (id, at, before, after) => {
    const earlier = new Date(Date.parse(at) - 1).toISOString()
    for (const prompt of [[500, 12, 45], [7, 271_991, 3]] satisfies Prompt[]) {
      for (const speed of ['standard', 'slow', 'fast'] as const) {
        await checkRequest(id, before, prompt, speed, earlier)
        await checkRequest(id, after ?? prices[id], prompt, speed, at)
      }
    }
  })
})

describe('Models with fast already in the recorded price', () => {
  // Only aliases where all four ordinary token rates are the same as
  // Platform's fast rates. Other hosts also sell products named "-fast".
  const aliases = [
    'gpt-5.4', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
    'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra',
    'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra', 'grok-4.7',
    'claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-fable-5-2',
  ]

  it.each(['standard', 'fast'])('charges each verified alias once with speed=%s', async speed => {
    const rows = aliases.map((name, i) => usageEntrySchema.parse({
      timestamp: '2026-12-22T12:00:00Z', requestId: 'r' + i, message: {
        model: name + '-fast', id: 'm' + i, usage: {
          input_tokens: 113, output_tokens: 31, cache_creation_input_tokens: 87,
          cache_read_input_tokens: 777, speed,
        },
      },
    }))
    const [native] = await referenceRows(rows)
    const files = new InMemoryFileOps()
    await files.putDoc('logs/a.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const [app] = await loadDailyUsageData({ files, dir: 'logs' })
    expect(app.priceMissing).toBe(false)
    for (const id of aliases) {
      const [input, output, write, read, fast] = prices[id]
      const amount = (input * 113 + output * 31 + write * 87 + read * 777) * fast! / 1e6
      // v20.1.4 doubles this particular already-fast price again when
      // both signals are present. Platform has only one served tier.
      let nativeAmount = id === 'claude-opus-4-8' && speed === 'fast' ? amount * 2 : amount
      if (isCcusage2013 && id === 'gpt-6.3-astra') nativeAmount = 0
      expect(native.modelBreakdowns.find(m => m.modelName === id + (speed === 'fast' ? '-fast-fast' : '-fast'))?.cost, id)
        .toBeCloseTo(nativeAmount, 10)
      expect(app.modelBreakdowns.find(m => m.modelName === id + '-fast')?.cost, id).toBeCloseTo(amount, 10)
    }
  })

  it('composes dated and vendor-prefixed aliases with the long tier and unscaled search', async () => {
    const files = new InMemoryFileOps()
    const row = usageEntrySchema.parse({
      timestamp: '2026-12-22T12:00:00Z',
      message: { model: 'openai/gpt-5.5-fast-20261201', usage: {
        input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 273_000,
        server_tool_use: { web_search_requests: 2 }, speed: 'fast',
      } },
    })
    await files.putDoc('logs/a.jsonl', JSON.stringify(row))
    expect(await loadSessionUsageTotals({ files, transcript: 'logs/a.jsonl' })).toEqual({
      totalCost: ((273_010 * 10 + 100 * 45) * 2.5 / 1e6) + 0.02,
      totalTokens: 273_110, priceMissing: false, usageIncomplete: false,
    })
  })

  it.each(['kimi-k3-fast', 'gemini-4-neon-fast', 'gpt-5.5:fast', 'glm-5.3-fast', 'gpt-5.5-fast-fast'])(
    'keeps %s separate from the base model without evidence of a shared rate', async model => {
      const files = new InMemoryFileOps()
      const row = usageEntrySchema.parse({
        timestamp: '2026-12-22T12:00:00Z', message: { model, usage: { input_tokens: 5, output_tokens: 10 } },
      })
      await files.putDoc('logs/a.jsonl', JSON.stringify(row))
      expect(await loadSessionUsageTotals({ files, transcript: 'logs/a.jsonl' }))
        .toMatchObject({ totalTokens: 15, totalCost: 0, priceMissing: true })
    },
  )
})

// Exercise every static card, including dated aliases and host-specific
// prices that aren't part of the Platform picker. Keep expected prices
// independent of the app's JSON and of CCUsage's LiteLLM snapshot.
type Buckets = [input: number, output: number, write: number, read: number, hourly: number]
const opus4: Buckets = [15, 75, 18.75, 1.5, 30]
const opus45: Buckets = [5, 25, 6.25, 0.5, 10]
const sonnet: Buckets = [3, 15, 3.75, 0.3, 6]
const otherRates: Record<string, Buckets> = {
  'claude-3-7-sonnet-20250219': sonnet,
  'claude-3-haiku-20240307': [0.25, 1.25, 0.3, 0.03, 0.5],
  'claude-3-opus-20240229': opus4,
  'claude-4-opus-20250514': opus4,
  'claude-4-sonnet-20250514': sonnet,
  'claude-haiku-4-5-20251001': [1, 5, 1.25, 0.1, 2],
  'claude-opus-4-1': opus4,
  'claude-opus-4-1-20250805': opus4,
  'claude-opus-4-20250514': opus4,
  'claude-opus-4-5': opus45,
  'claude-opus-4-5-20251101': opus45,
  'claude-opus-4-6-20260205': opus45,
  'claude-sonnet-4-20250514': sonnet,
  'claude-sonnet-4-5': sonnet,
  'claude-sonnet-4-5-20250929': sonnet,
  'claude-sonnet-4-5-20250929-v1:0': sonnet,
  'z-ai/glm-5.2': [1.2, 4.2, 0, 0.12, 0],
  'moonshotai/kimi-k2.7-code': [0.73, 3.5, 0.73, 0.073, 1.46],
  'moonshotai/kimi-k2.6': [0.646, 2.72, 0.646, 0.0646, 1.292],
}

function appBuckets(id: string): Buckets {
  if (otherRates[id]) return otherRates[id]
  const [input, output, write, read] = prices[id]
  return [input, output, write, read, id.startsWith('claude-') ? 2 * input : write]
}

// Explicit differences against v20.1.4 offline. A bundled price or an
// inferred cache premium must never silently replace a known proxy price.
function referenceBuckets(id: string): Buckets {
  if (isCcusage2013) {
    if (id === 'gpt-6.3-astra') return [0, 0, 0, 0, 0]
    if (id === 'deepseek-v4.1-flash') return [0.0868, 0.21, 0.0868, 0.007, 0.0868]
    if (id === 'muse-spark-1.3-contributor') return [0.1, 0.2, 0.125, 0.002, 0.2]
  }
  if (['claude-4-opus-20250514', 'claude-4-sonnet-20250514', 'claude-opus-5-6', 'claude-sonnet-5-6'].includes(id)) {
    return [0, 0, 0, 0, 0]
  }
  if (id === 'gpt-5.6-sol') return [5, 30, 6.25, 0.5, 12.5]
  if (id === 'deepseek-v4.1-flash') return [0.063, 0.252, 0.063, 0.00315, 0.063]
  if (id === 'glm-5.3-flash') return [0.15, 0.5, 0, 0.03, 0.15]
  if (['glm-5.3', 'glm-5.2', 'z-ai/glm-5.2'].includes(id)) return [1.4, 4.4, 0, 0.26, 1.4]
  if (id === 'muse-spark-1.3-contributor') return [0.1111, 0.2222, 0.138875, 0.0111, 0.2222]
  const [input, output, write, read] = appBuckets(id.replace(/^moonshotai\//, ''))
  if (id.startsWith('muse-') || id.includes('kimi-k2.')) return [input, output, input * 1.25, read, input * 2]
  if (id.startsWith('kimi-k3')) return [input, output, write, read, input * 2]
  if (/^gpt-(5\.6|6)/.test(id)) return [input, output, write, read, write * 2]
  return appBuckets(id)
}

describe('All rate cards against CCUsage offline', () => {
  const models = [...Object.keys(prices), ...Object.keys(otherRates)]
  it('has independently pinned controls for every bundled model', () => {
    expect(models.slice().sort()).toEqual(Object.keys(MODEL_PRICING).sort())
  })

  const n = 10_000
  const cases: [string, number, Record<string, unknown>][] = [
    ['input', 0, { input_tokens: n }],
    ['output', 1, { output_tokens: n }],
    ['5m writes', 2, { cache_creation_input_tokens: n, cache_creation: { ephemeral_5m_input_tokens: n } }],
    ['reads', 3, { cache_read_input_tokens: n }],
    ['1h writes', 4, { cache_creation_input_tokens: n, cache_creation: { ephemeral_1h_input_tokens: n } }],
  ]

  it.each(cases)('isolates %s for every model, including non-Platform prices', async (_label, bucket, counters) => {
    const rows = models.map((model, i) => usageEntrySchema.parse({
      timestamp: '2026-12-22T11:00:00Z', requestId: 'req-' + i, message: {
        id: 'msg-' + i, model, usage: { input_tokens: 0, output_tokens: 0, ...counters },
      },
    }))
    const files = new InMemoryFileOps()
    await files.putDoc('logs/a.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const [reference] = await referenceRows(rows)
    const [app] = await loadDailyUsageData({ files, dir: 'logs' })
    expect(app.priceMissing).toBe(false)
    for (const [report, rates] of [[reference, referenceBuckets], [app, appBuckets]] as const) {
      const byName = new Map(report.modelBreakdowns.map(model => [model.modelName, model]))
      expect(byName.size).toBe(models.length)
      for (const id of models) {
        const item = byName.get(id)!
        expect(item.inputTokens + item.outputTokens + item.cacheCreationTokens + item.cacheReadTokens, id).toBe(n)
        expect.soft(item.cost, id).toBeCloseTo(rates(id)[bucket] * n / 1e6, 10)
      }
    }
  })

  // The released Claude adapter uses a different fast schedule for these
  // names. Upstream added the GPT-6.2/6.3 multipliers after v20.1.4.
  const referenceFast: Record<string, number> = {
    'claude-opus-4-7': 6,
    'gpt-6.2-sol': 1, 'gpt-6.2-astra': 1, 'gpt-6.3-astra': 1,
    'grok-4.5': 1, 'grok-4.6': 1, 'grok-4.7': 1, 'kimi-k3': 1,
  }

  it.each([
    ['standard', -1], ['standard', 0], ['standard', 1],
    ['fast', -1], ['fast', 0], ['fast', 1],
  ] as const)('checks every proxy model against the CLI at %s speed, threshold offset %i', async (speed, offset) => {
    const expected = new Map<string, number>()
    const rows = Object.keys(prices).map((model, i) => {
      const [firstPremium, inRatio, outRatio] = premium(model) ?? [Infinity, 1, 1]
      const cutoff = firstPremium === Infinity ? 200_000 : firstPremium - (model.startsWith('grok-') ? 0 : 1)
      const prompt = cutoff + offset
      const [input, output, write, read] = referenceBuckets(model)
      const [fresh, generated, reads] = [3, 209, 11]
      const writes = prompt - fresh - reads
      const promptPart = (input * fresh + read * reads + write * writes) * (prompt >= firstPremium ? inRatio : 1)
      const outputPart = output * generated * (prompt >= firstPremium ? outRatio : 1)
      const fast = referenceFast[model] ?? prices[model][4] ?? 1
      const factor = speed === 'fast' ? fast : 1
      expected.set(model + (speed === 'fast' ? '-fast' : ''), (promptPart + outputPart) * factor / 1e6)
      return usageEntrySchema.parse({
        timestamp: '2026-12-22T12:00:00Z', requestId: 'r' + i, message: {
          id: 'm' + i, model, usage: {
            input_tokens: fresh, output_tokens: generated, cache_read_input_tokens: reads,
            cache_creation_input_tokens: writes, speed,
            // Keep the tier comparison independent of the v20.1.3 zero
            // padding bug, which has its own direct regression test.
            cache_creation: { ephemeral_5m_input_tokens: writes, ephemeral_1h_input_tokens: 0 },
          },
        },
      })
    })
    const [reference] = await referenceRows(rows)
    expect(reference.modelBreakdowns).toHaveLength(expected.size)
    for (const { modelName, cost } of reference.modelBreakdowns) {
      expect.soft(cost, modelName).toBeCloseTo(expected.get(modelName)!, 9)
    }
  })
})
