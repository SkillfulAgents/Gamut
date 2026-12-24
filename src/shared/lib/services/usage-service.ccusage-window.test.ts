import { describe, expect, it, vi } from 'vitest'
import { InMemoryFileOps } from '../agent-actor/testing/in-memory-file-ops'
import { usageEntrySchema } from './usage-transcript-schema'
import { loadDailyUsageData } from './usage-service'

vi.mock('../config/settings', () => ({ getSettings: async () => ({}) }))

// Use local dates, just as the Usage page does. No dependence on today's date.
const midnight = new Date(2026, 4, 22).getTime()
const day = 86_400_000
const since = '20260522'

function request(at: number, extra: Record<string, unknown> = {}) {
  return {
    timestamp: new Date(at).toISOString(),
    message: { id: 'msg', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 25 } },
    ...extra,
  }
}

const current = request(midnight)
const old = request(midnight - 14 * day)
const replay = { ...current, isSidechain: true }

function line(entry: unknown) {
  return JSON.stringify(usageEntrySchema.parse(entry)) + '\n'
}

async function logs(contents: Record<string, unknown[]>, modified: Record<string, number> = {}) {
  const files = new InMemoryFileOps()
  for (const [name, entries] of Object.entries(contents)) {
    await files.putDoc('logs/' + name, entries.map(line).join(''))
  }
  const stat = files.stat.bind(files)
  const stats = vi.spyOn(files, 'stat').mockImplementation(async path => {
    const info = await stat(path)
    return info && { ...info, mtimeMs: modified[path.slice(5)] ?? midnight }
  })
  const opened = vi.spyOn(files, 'open')
  const loadStatus = { incomplete: false }
  const read = (date = since) => loadDailyUsageData({ files, dir: 'logs', since: date, loadStatus })
  return { files, stats, opened, loadStatus, read }
}

describe('Usage transcript modification-time cutoff', () => {
  it('opens files at local midnight, skipping even recent rows in older files without a probe', async () => {
    const { opened, stats, read, loadStatus } = await logs({
      'before.jsonl': [{ ...current, requestId: 'restored' }],
      'at.jsonl': [request(midnight - 1), current],
      'after.jsonl': [old],
    }, { 'before.jsonl': midnight - 1, 'after.jsonl': midnight + 1 })
    expect(await read()).toMatchObject([{ date: '2026-05-22', inputTokens: 100, outputTokens: 25 }])
    expect(stats).toHaveBeenCalledTimes(3)
    expect(opened.mock.calls.map(([path]) => path).sort()).toEqual(['logs/after.jsonl', 'logs/at.jsonl'])
    expect(loadStatus.incomplete).toBe(false)
  })

  it('returns an empty report without opening any old transcripts', async () => {
    const { opened, read } = await logs({ 'old.jsonl': [current] }, { 'old.jsonl': midnight - day })
    expect(await read()).toEqual([])
    expect(opened).not.toHaveBeenCalled()
    expect(await read('20260521')).toMatchObject([{ inputTokens: 100 }])
    expect(opened).toHaveBeenCalledOnce()
  })

  it('recognizes a byte order mark and escaped timestamps in a selected export ending in older rows', async () => {
    const { files, opened, read, loadStatus } = await logs({ 'export.jsonl': [] })
    const first = line(current).replace('"timestamp"', '"\\u0074imestamp"')
    await files.putDoc('logs/export.jsonl', '\ufeff' + first + line(old))
    expect(await read()).toMatchObject([{ date: '2026-05-22', inputTokens: 100, outputTokens: 25 }])
    expect(opened).toHaveBeenCalledOnce()
    expect(loadStatus.incomplete).toBe(false)
  })

  it('reads every matching file once per scan, including same-size rewrites with identical mtimes', async () => {
    const { files, read, stats, opened } = await logs({ 'a.jsonl': [current] })
    const before = await read()
    expect(await read()).toEqual(before)
    const replacement = { ...current, message: { ...current.message, usage: { input_tokens: 250, output_tokens: 40 } } }
    expect(line(replacement).length).toBe(line(current).length)
    await files.putDoc('logs/a.jsonl', line(replacement))
    expect(await read()).toMatchObject([{ inputTokens: 250, outputTokens: 40 }])
    expect(stats).toHaveBeenCalledTimes(3)
    expect(opened).toHaveBeenCalledTimes(3)
  })

  it('reads through EOF when a transcript grows between the mtime check and the open', async () => {
    const large = { ...current, message: { ...current.message, content: 'x'.repeat(128 * 1024) } }
    const { files, stats, read, loadStatus } = await logs({ 'a.jsonl': [large] })
    const before = await files.stat('logs/a.jsonl')
    await files.append('logs/a.jsonl', line({ ...current, message: { ...current.message, id: 'next' } }))
    stats.mockResolvedValueOnce(before)

    expect(await read()).toMatchObject([{ inputTokens: 200, outputTokens: 50 }])
    expect(loadStatus.incomplete).toBe(false)
  })

  it('recognizes escaped counters with no literal underscores after many escaped newlines', async () => {
    const { files, read, loadStatus } = await logs({ 'a.jsonl': [] })
    const content = 'line one\nline two\n'.repeat(5_000)
    const row = line({ ...current, message: { ...current.message, content } }).replaceAll('_', '\\u005f')
    await files.putDoc('logs/a.jsonl', row)
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 25 }])
    expect(loadStatus.incomplete).toBe(false)
  })

  it.each(['a/subagents/agent-x.jsonl', 'a/subagents/workflows/run/agent-x.jsonl', 'renamed.jsonl'])(
    'does not reopen an older parent for a recent replay in %s', async name => {
      const { opened, read } = await logs({
        'a.jsonl': [{ ...old, sessionId: 'a', requestId: 'r' }],
        [name]: [{ ...replay, sessionId: 'a', requestId: 'r' }],
      }, { 'a.jsonl': midnight - 1 })
      // Only the recent copy is visible in this window. A wider report
      // sees both copies and assigns the request to its original date.
      expect(await read()).toMatchObject([{ date: '2026-05-22', inputTokens: 100 }])
      expect(opened.mock.calls.map(([path]) => path)).toEqual(['logs/' + name])
      expect(await read('20260501')).toMatchObject([{ date: '2026-05-08', inputTokens: 100 }])
    },
  )

  it('still reconciles copies in selected files before applying the row cutoff', async () => {
    const richer = { ...old, requestId: 'req', message: { ...old.message, usage: { output_tokens: 500 } } }
    const { read } = await logs({ 'a.jsonl': [richer, { ...current, requestId: 'req' }] })
    expect(await read()).toEqual([])
  })

  it.each(['missing', 'error'])('skips a failed stat (%s) and flags incomplete totals', async kind => {
    const { opened, read, loadStatus, stats } = await logs({ 'a.jsonl': [current], 'b.jsonl': [current] })
    if (kind === 'missing') stats.mockResolvedValueOnce(null)
    else stats.mockRejectedValueOnce(new Error('metadata unavailable'))
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    expect(opened).toHaveBeenCalledOnce()
    expect(loadStatus.incomplete).toBe(true)
  })

  it('keeps the readable totals and flags folders past the traversal limit', async () => {
    const { read, loadStatus, opened } = await logs({
      's.jsonl': [current],
      ['nested/'.repeat(16) + 'too-deep.jsonl']: [{ ...current, requestId: 'other' }],
    })
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 25 }])
    expect(opened.mock.calls.map(([path]) => path)).toEqual(['logs/s.jsonl'])
    expect(loadStatus.incomplete).toBe(true)
  })

  it('does not stat individual files for an all-time report', async () => {
    const { files, opened, stats } = await logs({ 'a.jsonl': [old] })
    expect(await loadDailyUsageData({ files, dir: 'logs' })).toMatchObject([{ inputTokens: 100 }])
    expect(stats).not.toHaveBeenCalled()
    expect(opened).toHaveBeenCalledOnce()
  })
})
