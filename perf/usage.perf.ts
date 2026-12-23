/**
 * Measure the Usage dashboard through the API and real agent actors. A
 * restored transcript has recent billable usage despite its old file date.
 * Pin the amount as well as the work to refresh it on a network volume.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { usageEntrySchema } from '@shared/lib/services/usage-transcript-schema'
import { bootPerfApp, expectWithinBudget, measure, type PerfApp } from './harness'

describe('Usage on a settled workspace', () => {
  let perf: PerfApp
  let appendRequest: (id: string) => Promise<void>

  beforeAll(async () => {
    perf = await bootPerfApp('small')
    const { agents } = await import('@shared/lib/agent-actor')
    const agent = await agents.require(perf.seeded.agentSlugs[0])
    const sessionId = perf.seeded.latestVisibleByAgent[agent.slug]
    // The files were just created. Put the report far enough beyond both
    // the seeded logs and the real filesystem's current timestamp tick.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2040, 0, 1, 12))
    appendRequest = async id => {
      const row = usageEntrySchema.parse({
        timestamp: new Date().toISOString(), sessionId, requestId: id,
        message: {
          id, model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 20 },
        },
      })
      await agent.files.append(`.claude/projects/-workspace/${sessionId}.jsonl`, JSON.stringify(row) + '\n')
    }
    await appendRequest('first')
  })

  afterAll(async () => {
    vi.useRealTimers()
    await perf?.dispose()
  })

  async function scan(requests: number) {
    const { result, measurement } = await measure(() => perf.request('/api/usage?days=1'))
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({
      usageIncomplete: false, priceMissing: false,
      daily: [{ totalTokens: 130 * requests, totalCost: expect.closeTo(0.000525 * requests, 9) }],
    })
    return measurement
  }

  it('checks unfamiliar files once, skips unchanged content, and rereads one changed log', async () => {
    const cold = await scan(1)
    expectWithinBudget('small: Usage, first visit', cold, {
      totalOps: 785, ops: { readdir: 5, stat: 260, open: 260, 'handle.read': 260 },
      bytesRead: 3_593_526, wallMs: 1000,
    })
    const repeat = await scan(1)
    expectWithinBudget('small: Usage, unchanged', repeat, {
      totalOps: 265, ops: { readdir: 5, stat: 260, open: 0, 'handle.read': 0 },
      bytesRead: 0, wallMs: 350,
    })
    await appendRequest('second')
    const changed = await scan(2)
    expectWithinBudget('small: Usage, one change', changed, {
      totalOps: 267, ops: { readdir: 5, stat: 260, open: 1, 'handle.read': 1 },
      bytesRead: 14_916, wallMs: 350,
    })
  })
})
