import { describe, expect, it, vi } from 'vitest'
import { InMemoryFileOps } from '../agent-actor/testing/in-memory-file-ops'
import { loadDailyUsageData, loadSessionUsageTotals } from './usage-service'
import { isCcusage2013, referenceTotals } from './testing/ccusage-reference'
import { hourlyCacheMessageId } from './usage-transcript-schema'

vi.mock('../config/settings', () => ({ getSettings: async () => ({}) }))

const main = { type: 'message', model: null, input_tokens: 10, output_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 80 } }
const advisor = { type: 'advisor_message', model: 'claude-opus-4-6', input_tokens: 20, output_tokens: 10 }
const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0 }
const bad = { ...main, cache_creation: true }
const split = (second: unknown) => ({
  cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 10 },
  iterations: [main, second],
})

type Usage = Record<string, unknown>
function row(usage: Usage, extra = {}) {
  return {
    type: 'assistant', timestamp: '2026-07-15T12:03:05.000Z', sessionId: 's', requestId: 'r', uuid: 'a', ...extra,
    message: { model: 'claude-sonnet-4-6', id: 'm', usage: { input_tokens: 100, output_tokens: 25, ...usage } },
  }
}

async function check(rows: unknown[], tokens: number, cost: number, incomplete: boolean) {
  const files = new InMemoryFileOps()
  await files.putDoc('logs/s.jsonl', rows.map(item => JSON.stringify(item)).join('\n') + '\n')
  const loadStatus = { incomplete: false }
  const days = await loadDailyUsageData({ files, dir: 'logs', loadStatus })
  expect(loadStatus.incomplete).toBe(incomplete)
  expect(days.reduce((sum, d) => sum + d.inputTokens + d.outputTokens + d.cacheCreationTokens + d.cacheReadTokens, 0)).toBe(tokens)
  expect(days.reduce((sum, d) => sum + d.totalCost, 0)).toBeCloseTo(cost, 10)
  expect(await loadSessionUsageTotals({ files, transcript: 'logs/s.jsonl' })).toEqual({
    totalTokens: tokens, totalCost: expect.closeTo(cost, 10), usageIncomplete: incomplete, priceMissing: false,
  })
}

describe('CCUsage iteration accounting (#1423, #1719, #2085, #2672)', () => {
  // Assert independent expected totals as well as parity with the pinned
  // binary. A bad iteration also sets the app's incomplete-data indicator.
  // The last pair pins a known old result for a case fixed in v20.1.4.
  type Case = [string, Usage, number, number, boolean, legacy?: [tokens: number, cost: number]]
  const cases: Case[] = [
    ['malformed second split', split(bad), 225, 0.0010725, true, [135, 0.000735]],
    ['negative second split', split({ ...main, cache_creation: { ephemeral_5m_input_tokens: -1 } }), 225, 0.0010725, true, [135, 0.000735]],
    ['null second split', split({ ...main, cache_creation: null }), 225, 0.0010725, false, [135, 0.000735]],
    ['valid duration alongside invalid input', split({ ...main, input_tokens: -1 }), 225, 0.001275, true, [285, 0.001635]],
    ['valid sibling after unnamed advisor', { iterations: [{ ...advisor, model: null }, advisor] }, 155, 0.001025, true],
    ['malformed advisor before valid sibling', { iterations: [{ ...advisor, input_tokens: 'x' }, advisor] }, 155, 0.001025, true],
    ['compaction despite bad split', { ...zero, iterations: [bad, advisor] }, 0, 0, true, [30, 0.00035]],
    ['legitimate advisor-only call', { ...zero, iterations: [advisor] }, 30, 0.00035, false],
    ['advisor with separate duration details', { iterations: [{ ...advisor, ...split(main) }] }, 255, 0.002025, false, [315, 0.002625]],
    ['null advisor input', { iterations: [{ ...advisor, input_tokens: null }] }, 125, 0.000675, true],
    ['null advisor reads', { iterations: [{ ...advisor, cache_read_input_tokens: null }] }, 125, 0.000675, true],
    ['null advisor writes', { iterations: [{ ...advisor, cache_creation_input_tokens: null }] }, 125, 0.000675, true],
    ['fast advisor only', { iterations: [{ ...advisor, speed: 'fast' }] }, 155, 0.002775, false],
    ['two separately billed advisors', { iterations: [advisor, main, advisor] }, 265, 0.001855, false],
  ]

  it.each(cases)('%s', async (_name, usage, tokens, cost, incomplete, legacy) => {
    const lines = [row(usage)]
    const [nativeTokens, nativeCost] = isCcusage2013 && legacy ? legacy : [tokens, cost]
    expect(await referenceTotals(lines)).toEqual({ tokens: nativeTokens, cost: expect.closeTo(nativeCost, 10) })
    await check(lines, tokens, cost, incomplete)
    await check([{ type: 'progress', data: { type: 'agent_progress', message: lines[0] } }], tokens, cost, incomplete)
  })

  it('uses a separately recorded advisor model in legacy app transcripts', async () => {
    await check([row({ iterations: [{ ...advisor, model: null }] }, { advisorModel: advisor.model })], 155, 0.001025, false)
  })

  it('keeps advisor ordinals stable across recovered and malformed copies', async () => {
    const valid = row({ iterations: [advisor, advisor] })
    const partial = row({ iterations: [{ ...advisor, input_tokens: -1 }, advisor] })
    await check([valid, partial], 185, 0.001375, true)
    await check([partial, valid], 185, 0.001375, true)
  })

  it('rejects an unsafe summed split without a parent count', async () => {
    const large = { ...main, cache_creation: { ephemeral_1h_input_tokens: Number.MAX_SAFE_INTEGER } }
    await check([row({ iterations: [main, large] })], 0, 0, true)
    await check([row(split(large))], 225, 0.001275, false)
  })

  it.each([
    ['ordinary writes', { cache_creation_input_tokens: 100 }, undefined],
    ['zeroed parent', { ...zero, cache_creation: main.cache_creation, iterations: [main] }, undefined],
    ['zeroed advisor', { iterations: [{ ...advisor, ...zero, cache_creation: main.cache_creation }] }, undefined],
    ['untagged iteration', { iterations: [{ cache_creation: main.cache_creation }] }, undefined],
    ['hourly main', { cache_creation: main.cache_creation }, 'm'],
    ['hourly advisor only', { ...zero, iterations: [{ ...advisor, cache_creation: main.cache_creation }] }, 'm'],
    ['hourly advisor iteration', { iterations: [{ ...advisor, iterations: [main] }] }, 'm'],
  ] as const)('records Platform cache duration evidence for %s', (_name, usage, expected) => {
    expect(hourlyCacheMessageId(row(usage).message)).toBe(expected)
  })
})
