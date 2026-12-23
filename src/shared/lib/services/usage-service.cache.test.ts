import { beforeEach, describe, expect, it, vi } from 'vitest'
import { InMemoryFileOps } from '../agent-actor/testing/in-memory-file-ops'
import type { FileStat } from '../agent-actor/types'
import { loadDailyUsageData } from './usage-service'
import { UsageScanCache } from './usage-transcript-files'
import { usageEntrySchema } from './usage-transcript-schema'

const settings = vi.hoisted(() => vi.fn())
vi.mock('../config/settings', () => ({ getSettings: settings }))

const since = '20260522'
const today = new Date(2026, 4, 22, 12).getTime()
const old = new Date(2026, 3, 1, 12).getTime()
const model = 'claude-sonnet-4-6'
function response(sessionId: string, at = today, input = 100, id = sessionId, sidechain = false, output = 10) {
  return JSON.stringify(usageEntrySchema.parse({
    timestamp: new Date(at).toISOString(), sessionId, requestId: id, isSidechain: sidechain,
    message: { id, model, usage: { input_tokens: input, output_tokens: output } },
  })) + '\n'
}

function history() {
  const files = new InMemoryFileOps()
  const cache = new UsageScanCache()
  const metadata: Record<string, Partial<FileStat>> = {}
  const stat = files.stat.bind(files)
  vi.spyOn(files, 'stat').mockImplementation(async path => {
    const info = await stat(path)
    return info && { ...info, mtimeMs: today, ctimeMs: old, ...metadata[path] }
  })
  const opened = vi.spyOn(files, 'open')
  const read = (date = since) => loadDailyUsageData({ files, cache, dir: 'logs', since: date })
  return { files, cache, read, metadata, opened }
}

describe('Usage reads per agent', () => {
  beforeEach(() => { settings.mockReturnValue({}) })

  it('opens recent files once, reuses both kinds of file, and only reads the file that changes', async () => {
    const { files, cache, metadata, read, opened } = history()
    await files.putDoc('logs/a.jsonl', response('a'))
    await files.putDoc('logs/b.jsonl', response('b'))
    await files.putDoc('logs/old.jsonl', response('old', old))
    metadata['logs/old.jsonl'] = { mtimeMs: old }
    const result = await read()
    expect(result).toMatchObject([{ inputTokens: 200 }])
    expect(opened.mock.calls.map(([path]) => path).sort()).toEqual(['logs/a.jsonl', 'logs/b.jsonl', 'logs/old.jsonl'])
    opened.mockClear()
    expect(await read()).toEqual(result)
    expect(opened).not.toHaveBeenCalled()
    await files.append('logs/b.jsonl', response('b', today, 200, 'new'))
    expect(await read()).toMatchObject([{ inputTokens: 400 }])
    expect(opened.mock.calls.map(([path]) => path)).toEqual(['logs/b.jsonl'])
    opened.mockClear()
    await files.delete('logs/a.jsonl')
    expect(await read()).toMatchObject([{ inputTokens: 300 }])
    expect(opened).not.toHaveBeenCalled()
    expect(await loadDailyUsageData({ files, dir: 'logs', since, cache: new UsageScanCache() }))
      .toEqual(await loadDailyUsageData({ files, dir: 'logs', since, cache }))
  })

  it.each(['ctime', 'version'])('detects a same-size restore with an old mtime via %s', async kind => {
    const { files, read, metadata, opened } = history()
    const path = 'logs/a.jsonl'
    metadata[path] = kind === 'ctime' ? { mtimeMs: old } : { mtimeMs: old, ctimeMs: undefined, version: 'one' }
    await files.putDoc(path, response('a', old))
    expect(await read()).toEqual([])
    opened.mockClear()
    expect(await read()).toEqual([])
    expect(opened).not.toHaveBeenCalled()

    await files.putDoc(path, response('a'))
    if (kind === 'ctime') metadata[path].ctimeMs = old + 1
    else metadata[path].version = 'two'
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    opened.mockClear()
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    expect(opened).not.toHaveBeenCalled()

    await files.putDoc(path, response('a', today, 222))
    if (kind === 'ctime') metadata[path].ctimeMs = old + 2
    else metadata[path].version = 'three'
    expect(await read()).toMatchObject([{ inputTokens: 222 }])
  })

  it.each([undefined, 0, Date.now() + 60_000])('does not trust old mtimes alone when ctime is %s', async ctimeMs => {
    const { files, read, metadata } = history()
    const path = 'logs/a.jsonl'
    metadata[path] = { ctimeMs, mtimeMs: old }
    await files.putDoc(path, response('a', old))
    expect(await read()).toEqual([])
    await files.putDoc(path, response('a'))
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
  })

  it('reprices unmodified records and checks fork ownership on every read', async () => {
    const { files, cache, opened } = history()
    await files.putDoc('logs/a.jsonl', response('source'))
    const loadForkMetadata = vi.fn(async () => ({} as Record<string, { forkedFromSessionId: string }>))
    const scan = () => loadDailyUsageData({ files, cache, dir: 'logs', since, loadForkMetadata })
    expect(await scan()).toMatchObject([{ totalCost: 0.00045 }])
    opened.mockClear()
    settings.mockReturnValue({ modelPricing: { [model]: { inputPerMtok: 1, outputPerMtok: 5 } } })
    expect(await scan()).toMatchObject([{ totalCost: 0.00015 }])
    loadForkMetadata.mockResolvedValue({ a: { forkedFromSessionId: 'source' } })
    expect(await scan()).toEqual([])
    expect(opened).not.toHaveBeenCalled()
  })

  it('recomputes tie order when new files sort before the cached copy', async () => {
    const { files, read, opened } = history()
    await files.putDoc('logs/z.jsonl', response('z', today, 100, 'same'))
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 10 }])
    opened.mockClear()
    await files.putDoc('logs/a.jsonl', response('a', old))
    await files.putDoc('logs/b.jsonl', response('b', today, 99, 'same', false, 11))
    expect(await read()).toMatchObject([{ inputTokens: 99, outputTokens: 11 }])
    expect(opened.mock.calls.map(([name]) => name).sort()).toEqual(['logs/a.jsonl', 'logs/b.jsonl'])
    await files.delete('logs/b.jsonl')
    opened.mockClear()
    expect(await read()).toMatchObject([{ inputTokens: 100, outputTokens: 10 }])
    expect(opened).not.toHaveBeenCalled()
  })

  it('forgets deleted transcripts even if the same name and metadata reappear', async () => {
    const { files, read, opened } = history()
    const path = 'logs/a.jsonl'
    await files.putDoc(path, response('a'))
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    await files.delete(path)
    expect(await read()).toEqual([])
    await files.putDoc(path, response('a', today, 255))
    opened.mockClear()
    expect(await read()).toMatchObject([{ inputTokens: 255 }])
    expect(opened).toHaveBeenCalledOnce()
  })

  it('rereads oversized records without evicting the small files or dropping charges', async () => {
    const { files, read, opened } = history()
    await files.putDoc('logs/a.jsonl', response('a', today, 50, 'x'.repeat(300)))
    await files.putDoc('logs/b.jsonl', response('b', today, 100))
    const result = await read()
    expect(result).toMatchObject([{ inputTokens: 150, outputTokens: 20 }])
    opened.mockClear()
    expect(await read()).toEqual(result)
    expect(opened.mock.calls.map(([name]) => name)).toEqual(['logs/a.jsonl'])
  })

  it('rechecks group membership after an old-only scan, then deduplicates a new alias with its parent', async () => {
    const { files, read, metadata, opened } = history()
    const path = 'logs/renamed.jsonl'
    metadata[path] = { mtimeMs: old }
    await files.putDoc(path, response('source', old) + JSON.stringify({ padding: 'x'.repeat(80_000) }) + '\n' + response('source', old))
    expect(await read()).toEqual([])
    await files.putDoc('logs/new.jsonl', response('source', today, 200, 'source', true))
    expect(await read()).toEqual([])
    opened.mockClear()
    expect(await read()).toEqual([])
    expect(opened).not.toHaveBeenCalled()
    expect(await read('20260401')).toMatchObject([{ inputTokens: 100 }])
    expect(opened).not.toHaveBeenCalled()
    await files.delete(path)
    expect(await read()).toMatchObject([{ inputTokens: 200 }])
  })

  it('reconsiders an unchanged file for a wider date range and selects copies before the cutoff', async () => {
    const { files, read, metadata } = history()
    await files.putDoc('logs/older.jsonl', response('older', old))
    metadata['logs/older.jsonl'] = { mtimeMs: old }
    expect(await read()).toEqual([])
    expect(await read('20260401')).toMatchObject([{ inputTokens: 100 }])
    expect(await read()).toEqual([])
  })

  it('retries a damaged file while keeping its readable charges and reusing healthy siblings', async () => {
    const { files, cache, opened } = history()
    await files.putDoc('logs/a.jsonl', response('a'))
    await files.putDoc('logs/b.jsonl', response('b') + '{"message":')
    const scan = async (incomplete: boolean, inputTokens: number) => {
      const loadStatus = { incomplete: false }
      const daily = await loadDailyUsageData({ files, dir: 'logs', cache, since, loadStatus })
      expect(daily).toMatchObject([{ inputTokens }])
      expect(loadStatus.incomplete).toBe(incomplete)
    }
    await scan(true, 200)
    opened.mockClear()
    await scan(true, 200)
    expect(opened.mock.calls.map(([name]) => name)).toEqual(['logs/b.jsonl'])
    await files.putDoc('logs/b.jsonl', response('b', today, 200))
    opened.mockClear()
    await scan(false, 300)
    expect(opened.mock.calls.map(([name]) => name)).toEqual(['logs/b.jsonl'])
    opened.mockClear()
    await scan(false, 300)
    expect(opened).not.toHaveBeenCalled()
  })

  it('never remembers incomplete files and retries a failed read', async () => {
    const { files, cache, opened, read } = history()
    await files.putDoc('logs/a.jsonl', response('a'))
    opened.mockRejectedValueOnce(new Error('timed out'))
    const loadStatus = { incomplete: false }
    expect(await loadDailyUsageData({ files, dir: 'logs', cache, since, loadStatus })).toEqual([])
    expect(loadStatus.incomplete).toBe(true)
    expect(await read()).toMatchObject([{ inputTokens: 100 }])
    expect(opened).toHaveBeenCalledTimes(2)
  })
})
