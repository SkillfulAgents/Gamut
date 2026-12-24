/**
 * Measure the Usage dashboard through the API and real agent actors. Old
 * files cost a stat each. A matching file gets one stream on every scan.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { usageEntrySchema } from '@shared/lib/services/usage-transcript-schema'
import { bootPerfApp, expectWithinBudget, measure, type PerfApp } from './harness'

describe('Usage on a settled workspace', () => {
  let perf: PerfApp
  let appendRequest: (id: string, content?: string) => Promise<void>

  beforeAll(async () => {
    perf = await bootPerfApp('small')
    const { agents } = await import('@shared/lib/agent-actor')
    const agent = await agents.require(perf.seeded.agentSlugs[0])
    const sessionId = perf.seeded.latestVisibleByAgent[agent.slug]
    // The small profile's last file date is in July 2026. Appending updates
    // one mtime to the host's current time, bringing just that file in range.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 8, 1, 12))
    appendRequest = async (id, content) => {
      const row = usageEntrySchema.parse({
        timestamp: new Date().toISOString(), sessionId, requestId: id,
        message: {
          id, model: 'claude-sonnet-4-6', content,
          usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 20 },
        },
      })
      await agent.files.append(`.claude/projects/-workspace/${sessionId}.jsonl`, JSON.stringify(row) + '\n')
    }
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

  it('skips old files and reads the in-range transcript once per report', async () => {
    expectWithinBudget('small: Usage, all old', await scan(0), {
      totalOps: 265, ops: { readdir: 5, stat: 260, open: 0, 'handle.read': 0 },
      bytesRead: 0, wallMs: 350,
    })
    const oneFile = {
      totalOps: 268, ops: { readdir: 5, stat: 260, open: 1, 'handle.read': 2 },
      bytesRead: 14_688, wallMs: 350,
    }
    await appendRequest('first')
    expectWithinBudget('small: Usage, one recent file', await scan(1), oneFile)
    expectWithinBudget('small: Usage, unchanged', await scan(1), oneFile)
    await appendRequest('second')
    expectWithinBudget('small: Usage, after append', await scan(2), { ...oneFile, bytesRead: 14_916 })
    // A little over 128 KiB takes three default reads. Use the size from
    // the mtime check to read it in one go, plus the usual EOF check.
    await appendRequest('third', 'x'.repeat(128 * 1024))
    expectWithinBudget('small: Usage, larger transcript', await scan(3), { ...oneFile, bytesRead: 146_227 })
  })
})
