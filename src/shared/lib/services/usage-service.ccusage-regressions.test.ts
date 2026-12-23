import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import * as path from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const settingsMock = vi.fn()
vi.mock('../config/settings', () => ({
  getSettings: () => settingsMock(),
  getModelCatalogSettings: () => settingsMock().modelCatalog ?? {},
}))

import { calculateCost, loadDailyUsageData, loadSessionUsageTotals } from './usage-service'
import { LocalFileOps } from '@shared/lib/agent-actor/local-file-ops'
import { isCcusage2013, referenceTotals } from './testing/ccusage-reference'

/** A fixture's Claude directory as a workspace: the usage loaders read through file operations. */
function dailyOptions(claudePath: string) {
  return { files: new LocalFileOps(() => claudePath), dir: 'projects' }
}

/** One transcript by host path, as the workspace it sits in plus its name. */
function sessionOptions(sessionPath: string) {
  return { files: new LocalFileOps(() => path.dirname(sessionPath)), transcript: path.basename(sessionPath) }
}

type JsonlEntry = Record<string, unknown>

async function withTranscript<T>(
  entries: JsonlEntry[],
  run: (paths: { claudePath: string; sessionPath: string }) => Promise<T>,
): Promise<T> {
  const claudePath = mkdtempSync(path.join(tmpdir(), 'ccusage-regression-'))
  const projectPath = path.join(claudePath, 'projects', 'audit-project')
  const sessionPath = path.join(projectPath, 'session.jsonl')
  mkdirSync(projectPath, { recursive: true })
  writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`)

  try {
    return await run({ claudePath, sessionPath })
  } finally {
    rmSync(claudePath, { recursive: true, force: true })
  }
}

function assistantEntry(options: {
  id: string
  requestId?: string
  model?: string
  timestamp?: string
  usage: Record<string, unknown>
  costUSD?: number
  isSidechain?: boolean
}): JsonlEntry {
  return {
    type: 'assistant',
    timestamp: options.timestamp ?? '2026-08-20T12:00:00.000Z',
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(options.costUSD !== undefined ? { costUSD: options.costUSD } : {}),
    ...(options.isSidechain !== undefined ? { isSidechain: options.isSidechain } : {}),
    message: {
      id: options.id,
      model: options.model ?? 'claude-sonnet-4-6',
      usage: options.usage,
    },
  }
}

describe('CCUsage post-v15.2 calculation regressions', () => {
  beforeEach(() => {
    settingsMock.mockReturnValue({ llmProvider: 'anthropic' })
  })

  it('respects a price set for a fast deployment and a base override without stacking premiums', async () => {
    const base = { inputPerMtok: 3, outputPerMtok: 10, speedMultipliers: { fast: 4 } }
    settingsMock.mockReturnValue({ modelPricing: { 'gpt-5.5': base } })
    expect(await calculateCost('gpt-5.5-fast', 1_000, 0, 0, 0)).toBeCloseTo(0.012, 10)
    settingsMock.mockReturnValue({ modelPricing: {
      'gpt-5.5': base, 'gpt-5.5-fast': { inputPerMtok: 8, outputPerMtok: 30 },
    } })
    expect(await calculateCost('gpt-5.5-fast', 1_000, 0, 0, 0)).toBeCloseTo(0.008, 10)
    const row = assistantEntry({
      id: 'm', model: 'gpt-5.5-fast', usage: { speed: 'fast', input_tokens: 1_000, output_tokens: 0 },
    })
    await withTranscript([row], async ({ sessionPath }) => {
      expect(await loadSessionUsageTotals(sessionOptions(sessionPath))).toMatchObject({
        totalTokens: 1_000, totalCost: 0.008, priceMissing: false,
      })
    })
  })

  it('keeps an explicit one-hour rate on a model that normally has one write price', async () => {
    const model = 'gemini-4-carbon'
    settingsMock.mockReturnValue({ modelPricing: {
      [model]: { inputPerMtok: 4, outputPerMtok: 20, cacheCreation1hPerMtok: 7 },
    } })
    const entry = assistantEntry({ id: 'hourly', model, usage: {
      cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 150 },
    } })
    await withTranscript([entry], async ({ sessionPath }) => {
      const total = await loadSessionUsageTotals({
        ...sessionOptions(sessionPath), loadUsageMetadata: async () => ({ session: { platformHourlyCacheIds: ['hourly'] } }),
      })
      expect(total.totalCost).toBeCloseTo((50 * 4 + 150 * 7) / 1e6, 10)
    })
  })

  it('uses the richer total-usage snapshot when output token counts tie (ccusage #984)', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-partial',
        requestId: 'req-partial',
        costUSD: 0.02,
        usage: { input_tokens: 1, output_tokens: 100, cache_read_input_tokens: 0 },
      }),
      assistantEntry({
        id: 'msg-partial',
        requestId: 'req-partial',
        costUSD: 0.01,
        usage: { input_tokens: 1, output_tokens: 100, cache_read_input_tokens: 1_000 },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
        totalTokens: 1_101,
        totalCost: (1 * 3 + 100 * 15 + 1000 * 0.3) / 1_000_000,
      })
    })
  })

  it('ignores differences in reported costs when token snapshots are identical', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-cost-tie',
        requestId: 'req-cost-tie',
        costUSD: 0.01,
        usage: { input_tokens: 1, output_tokens: 100 },
      }),
      assistantEntry({
        id: 'msg-cost-tie',
        requestId: 'req-cost-tie',
        costUSD: 0.02,
        usage: { input_tokens: 1, output_tokens: 100 },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
        totalTokens: 101,
        totalCost: (1 * 3 + 100 * 15) / 1_000_000,
      })
    })
  })

  it('retains distinct non-sidechain request IDs that reuse a message ID (ccusage #984/#985)', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-reused',
        requestId: 'req-a',
        costUSD: 0.01,
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      assistantEntry({
        id: 'msg-reused',
        requestId: 'req-b',
        costUSD: 0.02,
        usage: { input_tokens: 20, output_tokens: 6 },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
        totalTokens: 41,
        totalCost: (30 * 3 + 11 * 15) / 1_000_000,
      })
    })
  })

  const mixedRequestOrders = [
    ['missing → req-a → req-b', ['missing', 'req-a', 'req-b']],
    ['missing → req-b → req-a', ['missing', 'req-b', 'req-a']],
    ['req-a → missing → req-b', ['req-a', 'missing', 'req-b']],
    ['req-a → req-b → missing', ['req-a', 'req-b', 'missing']],
    ['req-b → missing → req-a', ['req-b', 'missing', 'req-a']],
    ['req-b → req-a → missing', ['req-b', 'req-a', 'missing']],
  ] as const

  it.each(mixedRequestOrders)(
    'reconciles a requestless duplicate deterministically: %s',
    async (_label, order) => {
      const entriesByKey: Record<(typeof order)[number], JsonlEntry> = {
        missing: assistantEntry({
          id: 'msg-mixed-request-ids',
          costUSD: 0.03,
          // This is req-b's snapshot with a different recorded cost.
          // Deduplicate by token identity and compute the shared estimate.
          usage: { input_tokens: 20, output_tokens: 6 },
        }),
        'req-a': assistantEntry({
          id: 'msg-mixed-request-ids',
          requestId: 'req-a',
          costUSD: 0.01,
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        'req-b': assistantEntry({
          id: 'msg-mixed-request-ids',
          requestId: 'req-b',
          costUSD: 0.02,
          usage: { input_tokens: 20, output_tokens: 6 },
        }),
      }

      await withTranscript(
        order.map((key) => entriesByKey[key]),
        async ({ sessionPath }) => {
          await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
            totalTokens: 41,
            totalCost: (30 * 3 + 11 * 15) / 1_000_000,
          })
        },
      )
    },
  )

  it.each([
    ['replay before parent', ['replay', 'parent']],
    ['parent before replay', ['parent', 'replay']],
  ] as const)(
    'prefers a parent over its /btw replay but retains a genuine sidechain answer: %s (ccusage #913)',
    async (_label, order) => {
      const entriesByKey = {
        replay: assistantEntry({
          id: 'msg-parent',
          requestId: 'req-sidechain-replay',
          isSidechain: true,
          usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 50_000 },
        }),
        parent: assistantEntry({
          id: 'msg-parent',
          requestId: 'req-parent',
          isSidechain: false,
          usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 20 },
        }),
      }
      const entries = [
        ...order.map((key) => entriesByKey[key]),
        assistantEntry({
          id: 'msg-parent',
          requestId: 'req-parent',
          isSidechain: false,
          usage: { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 5 },
        }),
        assistantEntry({
          id: 'msg-genuine-sidechain-answer',
          requestId: 'req-genuine-sidechain-answer',
          isSidechain: true,
          usage: { input_tokens: 0, output_tokens: 30, cache_read_input_tokens: 700 },
        }),
      ]

      await withTranscript(entries, async ({ sessionPath }) => {
        await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
          totalTokens: 760,
          totalCost: 0.000816,
        })
      })
    },
  )

  it('uses the flat write total and the nested 1h share (ccusage #1221, #2726)', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-cache-duration',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          // The split can describe only part of the request. The remaining
          // writes are billed at the regular write rate.
          cache_creation_input_tokens: 999,
          cache_read_input_tokens: 30,
          cache_creation: {
            ephemeral_5m_input_tokens: 10,
            ephemeral_1h_input_tokens: 20,
          },
        },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
        totalTokens: 1_029,
        totalCost: (979 * 3.75 + 20 * 6 + 30 * 0.3) / 1_000_000,
      })
    })
  })

  it.each([
    [0, 0, 7_765],
    [40, 30, 50],
    [undefined, 30, 50],
    [null, 30, 50],
    [80, 30, 50],
  ] as const)('bounds 1h cache writes by the reported total %s (ccusage #2726)', async (total, short, long) => {
    const entry = assistantEntry({
      id: 'msg-bounded',
      usage: {
        cache_creation_input_tokens: total,
        cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long },
      },
    })
    await withTranscript([entry], async ({ sessionPath }) => {
      const count = total ?? short + long
      const oneHour = Math.min(count, long)
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: count,
        totalCost: ((count - oneHour) * 3.75 + oneHour * 6) / 1_000_000,
        usageIncomplete: false,
      })
    })
  })

  it('keeps billed tokens when the Messages API sends null cache and delta fields', async () => {
    const row = assistantEntry({
      id: 'no-cache',
      usage: {
        input_tokens: null, output_tokens: 15, cache_creation_input_tokens: null,
        cache_read_input_tokens: null, cache_creation: null, server_tool_use: null,
      },
    })
    await withTranscript([row], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toEqual({
        totalTokens: 15, totalCost: 15 * 15 / 1_000_000, priceMissing: false, usageIncomplete: false,
      })
    })
  })

  it('prices only identified Platform writes at the flat rate, even after switching providers', async () => {
    // Live Haiku 5.5 usage with an explicit 1h TTL. Native Claude and the
    // proxy send the same duration fields, but price them differently.
    const model = 'claude-haiku-5-5'
    const usage = {
      input_tokens: 22, output_tokens: 4, cache_creation_input_tokens: 6_850,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 6_850 },
    }
    const rows = ['platform', 'direct'].map((id) => assistantEntry({
      id, model, usage, timestamp: '2026-12-23T12:00:00Z',
    }))
    const loadUsageMetadata = vi.fn(async () => ({ session: { platformHourlyCacheIds: ['platform'] } }))
    await withTranscript(rows, async ({ claudePath, sessionPath }) => {
      const [day] = await loadDailyUsageData({ ...dailyOptions(claudePath), loadUsageMetadata })
      expect(day.cacheCreationTokens).toBe(13_700)
      expect(day.totalCost).toBeCloseTo(0.00086045 + 0.0013742, 10)
      settingsMock.mockReturnValue({ llmProvider: 'platform' })
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath), loadUsageMetadata }))
        .resolves.toMatchObject({ totalCost: day.totalCost, totalTokens: 13_752, usageIncomplete: false })
      expect(loadUsageMetadata).toHaveBeenCalledTimes(2)
      await expect(loadSessionUsageTotals({
        ...sessionOptions(sessionPath), loadUsageMetadata: async () => { throw new Error('unavailable') },
      })).resolves.toMatchObject({ totalTokens: 13_752, usageIncomplete: true })

      settingsMock.mockReturnValue({
        modelPricing: { [model]: { inputPerMtok: 1, outputPerMtok: 5, cacheCreation1hPerMtok: 0 } },
      })
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath), loadUsageMetadata }))
        .resolves.toMatchObject({ totalCost: 2 * (22 + 4 * 5) / 1_000_000, totalTokens: 13_752 })
    })
  })

  it('avoids a session index read for ordinary cache writes', async () => {
    const loadUsageMetadata = vi.fn(async () => ({}))
    const row = assistantEntry({ id: 'ordinary', usage: { cache_creation_input_tokens: 100 } })
    await withTranscript([row], async ({ sessionPath }) => {
      await loadSessionUsageTotals({ ...sessionOptions(sessionPath), loadUsageMetadata })
      expect(loadUsageMetadata).not.toHaveBeenCalled()
    })
  })

  it('sums complete main iteration splits without adding the advisor to its parent (#2085)', async () => {
    const entry = assistantEntry({
      id: 'msg-iterations',
      usage: {
        input_tokens: 4,
        cache_creation_input_tokens: 12_323,
        cache_creation: { ephemeral_5m_input_tokens: 1_181 },
        iterations: [
          { type: 'message', input_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 1_181 } },
          { type: 'advisor_message', model: 'claude-opus-5', cache_creation: { ephemeral_1h_input_tokens: 999 } },
          { type: 'message', input_tokens: 2, cache_creation: { ephemeral_1h_input_tokens: 11_142 } },
        ],
      },
    })
    await withTranscript([entry], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 4 + 12_323 + 999,
        totalCost: (4 * 3 + 1_181 * 3.75 + 11_142 * 6 + 999 * 10) / 1_000_000,
      })
    })
  })

  it('falls back to the parent split when a message iteration lacks its split', async () => {
    const entry = assistantEntry({
      id: 'msg-incomplete-split',
      usage: {
        cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_1h_input_tokens: 10 },
        iterations: [
          { type: 'message', model: null, cache_creation: { ephemeral_1h_input_tokens: 80 } },
          { type: 'message', cache_creation_input_tokens: 20 },
        ],
      },
    })
    await withTranscript([entry], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 100,
        totalCost: (90 * 3.75 + 10 * 6) / 1_000_000,
      })
    })
  })

  it('does not charge the stale split or advisor on a zeroed compaction copy (#2726)', async () => {
    const entry = assistantEntry({
      id: 'msg-compact',
      usage: {
        input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 7_765 },
        iterations: [
          { type: 'message', cache_creation: { ephemeral_1h_input_tokens: 7_765 } },
          { type: 'advisor_message', model: 'claude-opus-5', input_tokens: 100_000 },
        ],
      },
    })
    await withTranscript([entry], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 0, totalCost: 0, usageIncomplete: false,
      })
    })
  })

  it('counts advisor_message iterations under the advisor model (ccusage #1423)', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-advisor',
        requestId: 'req-advisor',
        model: 'claude-sonnet-4-20250514',
        timestamp: '2026-05-22T12:00:00.000Z',
        costUSD: 1.23,
        usage: {
          input_tokens: 2,
          output_tokens: 491,
          cache_creation_input_tokens: 7_853,
          cache_read_input_tokens: 226_584,
          iterations: [
            {
              type: 'message',
              input_tokens: 1,
              output_tokens: 45,
              cache_creation_input_tokens: 7_192,
              cache_read_input_tokens: 109_696,
            },
            {
              type: 'advisor_message',
              model: 'claude-opus-4-20250514',
              input_tokens: 159_419,
              output_tokens: 7_805,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            {
              type: 'message',
              input_tokens: 1,
              output_tokens: 446,
              cache_creation_input_tokens: 661,
              cache_read_input_tokens: 116_888,
            },
          ],
        },
      }),
    ]

    await withTranscript(entries, async ({ claudePath }) => {
      const [day] = await loadDailyUsageData({ ...dailyOptions(claudePath) })
      expect(day).toMatchObject({
        inputTokens: 159_421,
        outputTokens: 8_296,
        // ccusage 20.1.4 --mode calculate. Sonnet crossed 200K. The
        // independent Opus advisor did not. The parent's costUSD is stale.
        totalCost: 3.1825674,
      })
      expect(day.modelBreakdowns).toEqual(expect.arrayContaining([
        expect.objectContaining({ modelName: 'claude-sonnet-4-20250514', cost: 0.2059074 }),
        expect.objectContaining({ modelName: 'claude-opus-4-20250514', cost: 2.97666 }),
      ]))
      expect(day.modelBreakdowns.map(({ modelName }) => modelName).sort()).toEqual([
        'claude-opus-4-20250514',
        'claude-sonnet-4-20250514',
      ])
    })
  })

  it('applies the historical 6x fast-mode multiplier to Opus 4.6 (ccusage #886)', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-fast',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 1_000, output_tokens: 500, speed: 'fast' },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(
        loadSessionUsageTotals({ ...sessionOptions(sessionPath) }),
      ).resolves.toMatchObject({
        totalCost: 0.105,
      })
    })
  })

  it.each([
    'claude-4-sonnet-20250514', 'claude-sonnet-4-20250514', 'claude-sonnet-4',
    'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-5@20250929',
    'anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5-20250929-thinking',
  ])('prices the entire %s request above 200K prompt tokens (ccusage #2235)', async (model) => {
    const before = (3 * 3 + 1_000 * 15 + 100_000 * 3.75 + 99_997 * 0.3) / 1e6
    const after = (3 * 6 + 1_000 * 22.5 + 100_001 * 7.5 + 99_997 * 0.6) / 1e6
    expect(await calculateCost(model, 3, 1_000, 100_000, 99_997)).toBeCloseTo(before, 10)
    expect(await calculateCost(model, 3, 1_000, 100_001, 99_997)).toBeCloseTo(after, 10)
    expect(await calculateCost(model, 300_000, 1_000, 0, 0)).toBeCloseTo(1.8225, 10)
  })

  it('applies the 200K tier to every nested hourly write', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-long-1h-cache',
        model: 'claude-4-sonnet-20250514',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: {
            ephemeral_5m_input_tokens: 0,
            ephemeral_1h_input_tokens: 300_000,
          },
        },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(
        loadSessionUsageTotals({ ...sessionOptions(sessionPath) }),
      ).resolves.toMatchObject({
        totalTokens: 300_000,
        totalCost: 3.6,
      })
    })
  })

  it.each([
    ['claude-sonnet-4-6', 1.8225, 0.915],
    ['anthropic/claude-sonnet-4.6', 1.8225, 0.915],
    ['claude-opus-4-6', 3.0375, 1.525],
    ['claude-opus-4-6-20260205', 3.0375, 1.525],
    ['claude-opus-4-7', 1.525, 1.525],
  ] as const)('ends the beta long-context premium at 1M GA on %s (#2451)', async (model, beta, ga) => {
    const cutoff = Date.parse('2026-03-13T00:00:00Z')
    expect(await calculateCost(model, 300_000, 1_000, 0, 0, cutoff - 1)).toBeCloseTo(beta, 10)
    expect(await calculateCost(model, 300_000, 1_000, 0, 0, cutoff)).toBeCloseTo(ga, 10)
  })

  it.each([
    ['standard', 10, 37.5, 12.5, 20, 1],
    ['fast', 30, 150, 37.5, 60, 3],
  ] as const)('prices pre-GA Opus 4.6 %s across both TTLs and the UTC cutoff (#2451)', async (
    speed, fresh, output, short, long, read,
  ) => {
    const entry = assistantEntry({
      id: 'msg-beta', model: 'claude-opus-4-6', timestamp: '2026-03-13T01:59:59.999+02:00',
      usage: {
        speed, input_tokens: 3, output_tokens: 1_000, cache_read_input_tokens: 98,
        cache_creation: { ephemeral_5m_input_tokens: 100_000, ephemeral_1h_input_tokens: 99_900 },
      },
    })
    await withTranscript([entry], async ({ sessionPath }) => {
      const total = await loadSessionUsageTotals(sessionOptions(sessionPath))
      expect(total.totalCost).toBeCloseTo((3 * fresh + 1_000 * output + 100_000 * short + 99_900 * long + 98 * read) / 1e6, 10)
    })
  })

  it('counts cache writes when selecting a whole-request long-context tier (ccusage #1541)', async () => {
    // 10K fresh + 191K cache writes is above Grok's 200K prompt threshold.
    expect(await calculateCost('grok-4.5', 10_000, 1_000, 191_000, 0)).toBeCloseTo(
      (10_000 * 4 + 1_000 * 12 + 191_000 * 4) / 1_000_000,
      9,
    )
  })

  // Usage fields reproduced through the Platform Messages endpoint and Agent
  // SDK 0.3.356. The SDK supplies zero TTLs for vendors without a TTL split.
  it('counts GPT cache writes in both the billed prompt and the daily and session token counts', async () => {
    const row = assistantEntry({
      id: 'msg-luna',
      model: 'gpt-6-luna',
      timestamp: '2026-12-23T12:00:00Z',
      usage: {
        input_tokens: 3, output_tokens: 32,
        cache_creation_input_tokens: 293_027, cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        iterations: [], speed: 'standard',
      },
    })
    await withTranscript([row, row], async ({ claudePath, sessionPath }) => {
      // CCUsage 20.1.3 reproduces the loss. The same record is fixed
      // upstream in 20.1.4. Our expectations never depend on the runner.
      expect(await referenceTotals([row, row])).toEqual(isCcusage2013
        ? { tokens: 35, cost: expect.closeTo(0.0000163, 10) }
        : { tokens: 293_062, cost: expect.closeTo(0.07328135, 10) })
      const [day] = await loadDailyUsageData(dailyOptions(claudePath))
      expect(day).toMatchObject({
        inputTokens: 3, cacheCreationTokens: 293_027, outputTokens: 32,
        totalCost: 0.07328135,
        modelBreakdowns: [{ modelName: 'gpt-6-luna', cacheCreationTokens: 293_027, cost: 0.07328135 }],
      })
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toEqual({
        totalTokens: 293_062, totalCost: 0.07328135, usageIncomplete: false, priceMissing: false,
      })
    })
  })

  it.each([
    ['gpt-6.1-terra', 4_147, 50, 4_460, 0, 1, (4_147 + 50 * 5 + 4_460 * 1.25) * 2 / 1_000_000 + 0.01],
    ['grok-4.7', 5_588, 189, 0, 4_352, 2, (5_588 * 2 + 189 * 6 + 4_352 * 0.5) * 2 / 1_000_000 + 0.01],
    ['claude-opus-5-5', 1, 2, 0, 0, 3, (4 + 2 * 20) * 2 / 1_000_000 + 0.03],
  ] as const)('prices reported %s hosted searches once, outside token multipliers', async (model, input, output, writes, reads, searches, cost) => {
    const usage = {
      input_tokens: input, output_tokens: output,
      cache_creation_input_tokens: writes, cache_read_input_tokens: reads,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      speed: 'fast',
    }
    const response = { id: 'msg-search', model, timestamp: '2026-12-23T12:00:00Z' }
    const row = assistantEntry({
      ...response,
      usage: { ...usage, server_tool_use: { web_search_requests: searches, web_fetch_requests: 5 } },
    })
    const partial = assistantEntry({ ...response, usage })
    await withTranscript([partial, row, row], async ({ sessionPath }) => {
      const totals = await loadSessionUsageTotals(sessionOptions(sessionPath))
      expect(totals.totalCost).toBeCloseTo(cost, 10)
      expect(totals.totalTokens).toBe(input + output + writes + reads)
    })
  })

  it('retains valid token charges when a search count is malformed and flags the gap', async () => {
    const row = assistantEntry({
      id: 'bad-search', model: 'gpt-6-sol',
      usage: { input_tokens: 100, server_tool_use: { web_search_requests: -10 } },
    })
    await withTranscript([row], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 100, totalCost: 0.0002, usageIncomplete: true,
      })
    })
  })

  it('never invents a web search price for an unsupported model', async () => {
    const row = assistantEntry({
      id: 'no-hosted-search', model: 'gemini-4-hydrogen',
      usage: { input_tokens: 1_000, server_tool_use: { web_search_requests: 9 } },
    })
    await withTranscript([row], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 1_000, totalCost: 0.0015, priceMissing: true,
      })
    })
  })

  it('prefers a reported flex tier when an equally complete copy lacks speed', async () => {
    const row = { id: 'msg-flex', model: 'gpt-6-sol', usage: { input_tokens: 1_000 } }
    const entries = [assistantEntry(row), assistantEntry({ ...row, usage: { ...row.usage, speed: 'slow' } })]
    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 1_000, totalCost: 0.001,
      })
    })
  })

  it.each([true, false])('combines cumulative search, token and speed snapshots once (reverse=%s)', async (reverse) => {
    const model = 'gpt-6-sol'
    const rows = [
      { input_tokens: 100, speed: 'slow', server_tool_use: { web_search_requests: 1 } },
      { input_tokens: 900, server_tool_use: { web_search_requests: 2 } },
      { input_tokens: 1_000, output_tokens: 10 },
    ].map((usage) => assistantEntry({ id: 'msg-stream', model, usage }))
    await withTranscript(reverse ? rows.reverse() : rows, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 1_010, totalCost: (1_000 * 2 + 10 * 10) * 0.5 / 1_000_000 + 0.02,
        priceMissing: false, usageIncomplete: false,
      })
    })
  })

  it('does not import counts or speed from a sidechain replay into its parent', async () => {
    const parent = { id: 'msg-parent', model: 'gpt-6-sol', usage: { input_tokens: 1_000 } }
    const replay = assistantEntry({
      ...parent, isSidechain: true,
      usage: { ...parent.usage, speed: 'fast', server_tool_use: { web_search_requests: 5 } },
    })
    await withTranscript([replay, assistantEntry(parent)], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 1_000, totalCost: 0.002,
      })
    })
  })

  it('counts a reported search even when this row contains no token counters', async () => {
    const row = assistantEntry({ id: 'msg-only-search', usage: { server_tool_use: { web_search_requests: 1 } } })
    await withTranscript([row, row], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toEqual({
        totalTokens: 0, totalCost: 0.01, priceMissing: false, usageIncomplete: false,
      })
    })
  })

  it('flags undated usage without losing dated records', async () => {
    const row = assistantEntry({ id: 'msg-dated', usage: { input_tokens: 10 } })
    const undated = { ...row, timestamp: undefined }
    await withTranscript([row, undated], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toMatchObject({
        totalTokens: 10, usageIncomplete: true,
      })
    })
  })

  it.each(['progress only', 'progress first', 'direct first'])(
    'counts nested subagent usage once with its own date, search and advisor (%s, ccusage #977)', async (order) => {
      const direct = assistantEntry({
        id: 'msg-sub', requestId: 'req-sub', timestamp: '2026-12-22T12:00:00Z', isSidechain: true,
        usage: {
          input_tokens: 1_000,
          server_tool_use: { web_search_requests: 1 },
          iterations: [{ type: 'advisor_message', model: 'claude-opus-5', input_tokens: 100 }],
        },
      })
      const progress = {
        type: 'progress', timestamp: '2026-11-01T12:00:00Z', requestId: 'outer',
        data: { type: 'agent_progress', message: direct },
      }
      const rows = order === 'progress only' ? [progress] : [progress, direct]
      if (order === 'direct first') rows.reverse()
      await withTranscript(rows, async ({ claudePath, sessionPath }) => {
        const daily = await loadDailyUsageData({ ...dailyOptions(claudePath), since: '20261215' })
        expect(daily).toMatchObject([{ inputTokens: 1_100, totalCost: 0.0135 }])
        await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toEqual({
          totalTokens: 1_100, totalCost: 0.0135, priceMissing: false, usageIncomplete: false,
        })
      })
    },
  )

  it('never treats unrelated progress or a copied parent as another billed subagent', async () => {
    const parent = assistantEntry({ id: 'parent', requestId: 'req', usage: { input_tokens: 1 } })
    const replay = assistantEntry({ id: 'parent', requestId: 'copy', usage: { input_tokens: 10_000 } })
    const unrelated = assistantEntry({ id: 'other', usage: { output_tokens: 20_000 } })
    await withTranscript([
      { type: 'progress', data: { type: 'agent_progress', message: replay } },
      { type: 'progress', data: { type: 'bash_progress', message: unrelated } },
      { type: 'user', data: { type: 'agent_progress', message: unrelated } },
      parent,
    ], async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals(sessionOptions(sessionPath))).resolves.toEqual({
        totalTokens: 1, totalCost: 0.000003, priceMissing: false, usageIncomplete: false,
      })
    })
  })

  it('keeps readable siblings when an agent subdirectory cannot be listed', async () => {
    const row = assistantEntry({ id: 'msg-readable', usage: { input_tokens: 10 } })
    await withTranscript([row], async ({ claudePath }) => {
      const options = dailyOptions(claudePath)
      const list = options.files.list.bind(options.files)
      vi.spyOn(options.files, 'list').mockImplementation(async (dir) => {
        if (dir === 'projects/broken') throw new Error('directory unreadable')
        const entries = await list(dir)
        if (dir !== 'projects') return entries
        return [...entries, { ...entries[0], name: 'broken', path: 'projects/broken' }]
      })
      const loadStatus = { incomplete: false }
      expect(await loadDailyUsageData({ ...options, loadStatus })).toMatchObject([{ inputTokens: 10 }])
      expect(loadStatus.incomplete).toBe(true)
    })
  })

  it('counts nested 1h cache writes toward Grok’s context tier at its single write rate', async () => {
    const entries = [
      assistantEntry({
        id: 'msg-whole-request-1h-cache',
        model: 'grok-4.5',
        usage: {
          input_tokens: 10_000,
          output_tokens: 1_000,
          cache_read_input_tokens: 0,
          cache_creation: {
            ephemeral_5m_input_tokens: 0,
            ephemeral_1h_input_tokens: 191_000,
          },
        },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(
        loadSessionUsageTotals({ ...sessionOptions(sessionPath) }),
      ).resolves.toMatchObject({
        totalTokens: 202_000,
        // All prompt tokens use Grok's >=200K tier, including $4/M for writes.
        totalCost: 0.816,
      })
    })
  })

  it('inherits the canonical cache-write ratio for a Bedrock-prefixed Claude ID (#743 class)', async () => {
    expect(
      await calculateCost('us.anthropic.claude-sonnet-4-6', 0, 0, 1_000_000, 0),
    ).toBeCloseTo(3.75, 9)
  })

  it('does not bill GLM cache creation at its input-token rate (ccusage #1235)', async () => {
    expect(await calculateCost('z-ai/glm-5.2', 1_000_000, 0, 0, 0)).toBe(1.2)
    expect(await calculateCost('z-ai/glm-5.2', 0, 0, 1_000_000, 0)).toBe(0)
  })

  it.each([
    {
      label: 'a launch-period row',
      timestamp: '2026-08-20T12:00:00.000Z',
    },
    {
      label: 'a later row',
      timestamp: '2027-01-01T00:00:00.000Z',
    },
  ])(
    'uses permanent Sonnet 5 $2/$10 engine and cache rates for $label',
    async ({ timestamp }) => {
      const entries = [
        assistantEntry({
          id: `msg-sonnet-5-${timestamp}`,
          model: 'claude-sonnet-5',
          timestamp,
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 1_000_000,
            cache_read_input_tokens: 1_000_000,
            cache_creation: {
              ephemeral_5m_input_tokens: 1_000_000,
              ephemeral_1h_input_tokens: 1_000_000,
            },
          },
        }),
      ]

      await withTranscript(entries, async ({ sessionPath }) => {
        await expect(
          loadSessionUsageTotals({ ...sessionOptions(sessionPath) }),
        ).resolves.toMatchObject({
          totalTokens: 5_000_000,
          // $2 input + $10 output + $2.50 5m write + $4 1h write + $0.20 read.
          totalCost: 18.7,
        })
      })
    },
  )

  it('selects synthetic effective-dated rates by row timestamp when a process spans a cutoff', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })

    const frozenPreCutoffCatalogModel = {
      id: 'synthetic-effective-dated-model',
      pricing: {
        inputPerMtok: 2,
        outputPerMtok: 10,
        cacheCreationPerMtok: 2.5,
        cacheCreation1hPerMtok: 4,
        cacheReadPerMtok: 0.2,
      },
    }

    try {
      vi.setSystemTime(new Date('2029-12-31T12:00:00.000Z'))
      vi.resetModules()
      vi.doMock('../llm-provider', () => ({
        getProviderCatalog: () => [frozenPreCutoffCatalogModel],
        getEffectiveCatalog: () => [frozenPreCutoffCatalogModel],
      }))
      vi.doMock('./model-pricing.json', () => ({
        default: {
          'synthetic-effective-dated-model': {
            input: 4,
            output: 20,
            cacheCreation: 5,
            cacheCreation1h: 8,
            cacheRead: 0.4,
            historicalRates: [
              {
                before: '2030-01-01T00:00:00.000Z',
                input: 2,
                output: 10,
                cacheCreation: 2.5,
                cacheCreation1h: 4,
                cacheRead: 0.2,
              },
            ],
          },
        },
      }))

      const { loadSessionUsageTotals: loadEffectiveDated } = await import('./usage-service')
      const usage = {
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        cache_creation: {
          ephemeral_5m_input_tokens: 1_000_000,
          ephemeral_1h_input_tokens: 1_000_000,
        },
      }

      await withTranscript(
        [
          assistantEntry({
            id: 'msg-synthetic-before-cutoff',
            model: 'synthetic-effective-dated-model',
            timestamp: '2029-12-31T23:59:59.000Z',
            usage,
          }),
        ],
        async ({ sessionPath }) => {
          await expect(
            loadEffectiveDated({ ...sessionOptions(sessionPath) }),
          ).resolves.toMatchObject({
            totalTokens: 5_000_000,
            totalCost: 18.7,
          })
        },
      )

      vi.setSystemTime(new Date('2030-01-01T00:00:01.000Z'))
      await withTranscript(
        [
          assistantEntry({
            id: 'msg-synthetic-after-cutoff',
            model: 'synthetic-effective-dated-model',
            timestamp: '2030-01-01T00:00:01.000Z',
            usage,
          }),
        ],
        async ({ sessionPath }) => {
          await expect(
            loadEffectiveDated({ ...sessionOptions(sessionPath) }),
          ).resolves.toMatchObject({
            totalTokens: 5_000_000,
            totalCost: 37.4,
          })
        },
      )
    } finally {
      vi.doUnmock('../llm-provider')
      vi.doUnmock('./model-pricing.json')
      vi.useRealTimers()
      vi.resetModules()
    }
  })

  it.each([
    { label: 'standard', speed: undefined, expectedCost: 46.75 },
    { label: 'fast', speed: 'fast', expectedCost: 93.5 },
  ])('uses Opus 5 $label pricing for engine and cache buckets', async ({ speed, expectedCost }) => {
    const entries = [
      assistantEntry({
        id: `msg-opus-5-${speed ?? 'standard'}`,
        model: 'claude-opus-5',
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 1_000_000,
          cache_read_input_tokens: 1_000_000,
          cache_creation: {
            ephemeral_5m_input_tokens: 1_000_000,
            ephemeral_1h_input_tokens: 1_000_000,
          },
          ...(speed !== undefined ? { speed } : {}),
        },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(
        loadSessionUsageTotals({ ...sessionOptions(sessionPath) }),
      ).resolves.toMatchObject({
        totalTokens: 5_000_000,
        totalCost: expectedCost,
      })
    })
  })

  it.each([
    ['negative', -1],
    ['fractional', 1.5],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s token counts and marks usage incomplete', async (_label, invalidTokens) => {
    const entries = [
      assistantEntry({
        id: `msg-invalid-token-${invalidTokens}`,
        requestId: `req-invalid-token-${invalidTokens}`,
        usage: { input_tokens: invalidTokens, output_tokens: 0 },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
        totalTokens: 0,
        totalCost: 0,
        priceMissing: false,
        usageIncomplete: true,
      })
    })
  })

  it.each([
    ['message ID', { id: '', requestId: 'req-valid' }],
    ['request ID', { id: 'msg-valid', requestId: '' }],
    ['model ID', { id: 'msg-valid', requestId: 'req-valid', model: '' }],
  ])('rejects an explicitly empty %s', async (_label, ids) => {
    const entries = [
      assistantEntry({
        ...ids,
        costUSD: 0.01,
        usage: { input_tokens: 10, output_tokens: 1 },
      }),
    ]

    await withTranscript(entries, async ({ sessionPath }) => {
      await expect(loadSessionUsageTotals({ ...sessionOptions(sessionPath) })).resolves.toMatchObject({
        totalTokens: 0,
        totalCost: 0,
        usageIncomplete: true,
      })
    })
  })
})
