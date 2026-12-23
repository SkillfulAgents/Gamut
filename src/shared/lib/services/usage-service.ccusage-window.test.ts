import { describe, expect, it, vi } from 'vitest'
import { InMemoryFileOps } from '../agent-actor/testing/in-memory-file-ops'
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
const oldFile = midnight - 7 * day

async function logs(contents: Record<string, unknown[]>, recent: Record<string, number> = {}) {
  const files = new InMemoryFileOps()
  for (const [name, lines] of Object.entries(contents)) {
    await files.putDoc('logs/' + name, lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') + '\n')
  }
  const streamed: string[] = []
  const stat = files.stat.bind(files)
  vi.spyOn(files, 'stat').mockImplementation(async path => {
    const info = await stat(path)
    return info && { ...info, mtimeMs: recent[path.slice(5)] ?? oldFile }
  })
  const open = files.open.bind(files)
  vi.spyOn(files, 'open').mockImplementation(async path => {
    const file = await open(path)
    const stream = file.stream.bind(file)
    vi.spyOn(file, 'stream').mockImplementation(range => {
      streamed.push(path)
      return stream(range)
    })
    return file
  })
  const loadStatus = { incomplete: false }
  return { files, streamed, loadStatus, read: () => loadDailyUsageData({ files, dir: 'logs', since, loadStatus }) }
}

describe('CCUsage date windows and transcript groups (#1794, #2376, #2431)', () => {
  it.each([
    ['midnight', [current]],
    ['last line older', [current, old]],
    ['undated trailer bigger than the initial tail', [current, { padding: 'a'.repeat(32_768) }]],
    ['oversized undated row', [current, { padding: 'b'.repeat(1_048_576) }]],
    ['wrapped subagent', [{ type: 'progress', timestamp: old.timestamp, data: { message: current } }]],
    ['escaped timestamp key', [JSON.stringify(current).replace('"timestamp"', '"\\u0074imestamp"')]],
    ['UTF-8 byte order mark', ['\ufeff' + JSON.stringify(current)]],
  ] as const)('checks transcript timestamps after a restore with old mtimes (%s)', async (_name, lines) => {
    const { read, loadStatus } = await logs({ 'a.jsonl': [...lines] })
    expect(await read()).toMatchObject([{ date: '2026-05-22', inputTokens: 100, outputTokens: 25 }])
    expect(loadStatus.incomplete).toBe(false)
  })

  it('keeps a one-day mtime margin and streams only live sessions', async () => {
    const { read, streamed } = await logs({
      'stale.jsonl': [old],
      'edge.jsonl': [old],
      'today.jsonl': [request(midnight - 1), current],
    }, { 'edge.jsonl': midnight - day, 'today.jsonl': midnight })
    expect(await read()).toMatchObject([{ date: '2026-05-22', inputTokens: 100 }])
    expect(streamed.sort()).toEqual(['logs/edge.jsonl', 'logs/today.jsonl'])
  })

  it.each(['a/subagents/agent-x.jsonl', 'a/subagents/workflows/run/agent-x.jsonl', 'a/session.jsonl'])(
    'a recent replay in %s belongs to a request before the cutoff', async name => {
      const { read, streamed } = await logs({ 'a.jsonl': [old], [name]: [replay] }, { [name]: midnight })
      expect(await read()).toEqual([])
      expect(streamed).toContain('logs/a.jsonl')
    },
  )

  it('follows a shared serialized session id across renamed transcripts', async () => {
    const { read } = await logs({
      'before.jsonl': [{ type: 'system' }, { ...old, sessionId: 'abc' }],
      'after.jsonl': [{ ...replay, sessionId: 'abc' }],
    }, { 'after.jsonl': midnight })
    expect(await read()).toEqual([])
  })

  it.each(['live', 'stale'])('finds the first recorded session past a large %s header', async which => {
    const header = { padding: 'x'.repeat(128 * 1024) }
    const { read } = await logs({
      'alias.jsonl': [...(which === 'stale' ? [header] : []), { ...old, sessionId: 'original' }],
      'recent.jsonl': [...(which === 'live' ? [header] : []), { ...replay, sessionId: 'original' }],
    }, { 'recent.jsonl': midnight })
    expect(await read()).toEqual([])
  })

  it('includes the first whole line when the tail starts on an exact boundary', async () => {
    const padding = 16_384 - JSON.stringify(current).length - JSON.stringify(old).length - 2
    const { read } = await logs({
      'a.jsonl': [{ filler: 'x'.repeat(128 * 1024) }, current, JSON.stringify(old) + ' '.repeat(padding)],
    })
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 25 }])
  })

  it('follows path and serialized ids transitively without reviving unrelated sessions', async () => {
    const { read, streamed } = await logs({
      'parent.jsonl': [{ ...old, requestId: 'r' }],
      'other.jsonl': [old],
      'alias.jsonl': [{ timestamp: old.timestamp, sessionId: 'parent' }],
      'live.jsonl': [{ ...replay, sessionId: 'alias', requestId: 'r' }],
    }, { 'live.jsonl': midnight })
    expect(await read()).toEqual([])
    expect(streamed.sort()).toEqual(['logs/alias.jsonl', 'logs/live.jsonl', 'logs/parent.jsonl'])
  })

  it('reconciles the richer copy before applying the date filter', async () => {
    const richer = { ...old, requestId: 'req', message: { ...old.message, usage: { output_tokens: 500 } } }
    const { read } = await logs({ 'a.jsonl': [richer, { ...current, requestId: 'req' }] }, { 'a.jsonl': midnight })
    expect(await read()).toEqual([])
  })

  it('falls back to streaming when a stat fails and reports the partial scan', async () => {
    const { files, read, loadStatus } = await logs({ 'a.jsonl': [current] })
    vi.mocked(files.stat).mockRejectedValueOnce(new Error('metadata unavailable'))
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    expect(loadStatus.incomplete).toBe(true)
  })

  it('keeps the readable totals and flags folders past the traversal limit', async () => {
    const { files, read, loadStatus, streamed } = await logs({
      's.jsonl': [current],
      ['nested/'.repeat(16) + 'too-deep.jsonl']: [{ ...current, requestId: 'other' }],
    })
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 25 }])
    // The restored transcript fits in the first read.
    expect(vi.mocked(files.open).mock.calls.map(([path]) => path)).toEqual(['logs/s.jsonl'])
    expect(streamed).toEqual([])
    expect(loadStatus.incomplete).toBe(true)
  })

  it.each(['append', 'short read'])('streams instead of trusting an inconsistent probe after a %s', async change => {
    const { files, read, loadStatus, streamed } = await logs({
      'a.jsonl': change === 'append' ? [old] : [old, current],
    })
    const path = 'logs/a.jsonl'
    const open = vi.mocked(files.open).getMockImplementation()!
    vi.mocked(files.open).mockImplementationOnce(async name => {
      if (change === 'append') await files.append(name, JSON.stringify(current) + '\n')
      const file = await open(name)
      if (change === 'short read') {
        const short = Buffer.from(JSON.stringify(old) + '\n')
        vi.spyOn(file, 'readAt').mockResolvedValueOnce(short)
      }
      return file
    })
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 25 }])
    expect(streamed).toEqual([path])
    expect(loadStatus.incomplete).toBe(false)
  })

  it('closes a failed probe and attempts the full read', async () => {
    const { files, read, loadStatus } = await logs({ 'a.jsonl': [current] })
    const handle = await files.open('logs/a.jsonl')
    const close = vi.spyOn(handle, 'close')
    vi.spyOn(handle, 'readAt').mockRejectedValueOnce(new Error('stale handle'))
    vi.mocked(files.open).mockResolvedValueOnce(handle)
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    expect(loadStatus.incomplete).toBe(true)
    expect(close).toHaveBeenCalledOnce()
  })
})
