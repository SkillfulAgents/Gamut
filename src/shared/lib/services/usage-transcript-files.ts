import pLimit from 'p-limit'
import { streamLines } from '../agent-actor/jsonl-files'
import type { FileStat, StoreFileOps } from '../agent-actor/types'
import { workspaceBasename } from '../agent-actor/workspace-path'
import type { CountedUsage } from './usage-dedupe'
import { transcriptProbeSchema } from './usage-transcript-schema'

/** The normal root is the agent's project. Imported Claude directories
 * have an extra project-name component under projects/. */
function transcriptSessionId(path: string, root: string): string {
  const parts = path.slice(root ? root.length + 1 : 0).split('/')
  const first = workspaceBasename(root) === 'projects' ? 1 : 0
  const subagents = parts.indexOf('subagents', first + 1)
  if (subagents > first) return parts[subagents - 1]
  if (parts.length > first + 1) return parts[parts.length - 2]
  return parts[parts.length - 1].replace(/\.jsonl$/, '')
}

const HEAD = 16 * 1024
const TAIL = 16 * 1024
const MAX_TAIL = 1024 * 1024
const WHOLE = 64 * 1024

type UsageRecord = CountedUsage & { key?: string }

interface Evidence {
  // undefined means the id is still unknown. null means there was none.
  recorded?: string | null
  latest?: number
  rows?: UsageRecord[]
}

export interface FileUsage {
  owner: string
  order: number
  rows: UsageRecord[]
  markIncomplete(): void
}

interface Transcript extends Evidence {
  path: string
  owner: string
  order: number
  stat?: FileStat
}

// One actor owns these derived facts for its own workspace. Keep the small
// date/id evidence even when the unpriced rows no longer fit. Never retain
// message bodies, settings, balances or calculated prices.
const MAX_FILES = 16_384
const MAX_ROWS = 8_192
const MAX_ID = 256

function smallRecord(row: UsageRecord) {
  return (row.key?.length ?? 0) <= MAX_ID && (row.requestId?.length ?? 0) <= MAX_ID &&
    row.sessionId.length <= MAX_ID && (row.responseId?.length ?? 0) <= MAX_ID && row.model.length <= MAX_ID
}

function sameVersion(a: FileStat, b: FileStat) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs &&
    a.birthtimeMs === b.birthtimeMs && a.version === b.version && a.mode === b.mode
}

export class UsageScanCache {
  private entries = new Map<string, Evidence & { stat: FileStat }>()
  private timezone?: string

  clear() {
    this.entries.clear()
  }

  begin() {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (this.timezone !== timezone) this.clear()
    this.timezone = timezone
  }

  lookup(path: string, stat: FileStat) {
    const saved = this.entries.get(path)
    return saved && sameVersion(saved.stat, stat) ? saved : undefined
  }

  remember(transcripts: Transcript[], started: number) {
    const next: typeof this.entries = new Map()
    let remaining = MAX_ROWS
    for (const { path, stat, recorded, latest, rows } of transcripts) {
      if (next.size === MAX_FILES) break
      if (!stat || path.length > 4096 || (recorded && recorded.length > MAX_ID)) continue
      // During the filesystem's current tick another write can have the
      // exact same timestamps. Stores with only an mtime get no cache.
      const settled = stat.ctimeMs !== undefined && stat.ctimeMs > 0 && stat.ctimeMs < started - 1000
      if (!stat.version && !settled) continue
      const entry: Evidence & { stat: FileStat } = { stat, recorded, latest }
      if (rows) {
        // A narrower window needs no new tail read, even if the file is
        // too large to keep all of its individual requests.
        entry.latest = rows.reduce((last, row) => Math.max(last, row.timestampMs), latest ?? -Infinity)
        if (rows.length <= remaining && rows.every(smallRecord)) {
          entry.rows = rows
          remaining -= rows.length
        }
      }
      if (entry.latest !== undefined) next.set(path, entry)
    }
    this.entries = next
  }
}

/** Split a probe into complete lines. A tail includes the byte before
 * the window so a line starting exactly at the boundary is retained. */
function* linesOf(bytes: Uint8Array, partialStart = false) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let start = partialStart ? buffer.indexOf(10) + 1 : 0
  if (partialStart && !start) return
  while (start < buffer.length) {
    const end = buffer.indexOf(10, start)
    if (end < 0) {
      yield buffer.subarray(start)
      return
    }
    yield buffer.subarray(start, end)
    start = end + 1
  }
}

function* records(bytes: Uint8Array, partialStart: boolean) {
  for (const raw of linesOf(bytes, partialStart)) {
    const line = raw.toString('utf8').trim()
    if (!line) continue
    try {
      yield transcriptProbeSchema.parse(JSON.parse(line))
    } catch {
      // A truncated or oversized row is not evidence of an old date.
    }
  }
}

/** Discover the first recorded id during a normal read, even in a non-usage row. */
function firstId(line: Buffer) {
  if (!line.includes('sessionId') && !line.includes('\\u00')) return
  return records(line, false).next().value?.sessionId
}

function inspect(bytes: Uint8Array, partialStart: boolean) {
  let recorded: string | undefined
  let latest = -Infinity
  for (const row of records(bytes, partialStart)) {
    recorded ??= row.sessionId
    for (const stamp of [row.timestamp, row.data?.message.timestamp]) {
      if (!stamp) continue
      const time = Date.parse(stamp)
      if (time > latest) latest = time
    }
  }
  return { recorded, latest }
}

async function probe(files: StoreFileOps, item: Transcript, threshold: number, needId: boolean) {
  if (!item.stat) return
  const file = await files.open(item.path, { readAhead: false })
  // Use the size from the existing stat. A short read or a file growing
  // during inspection requires the ordinary stream, never a cached guess.
  const size = item.stat.size
  try {
    if (item.latest === undefined) {
      for (let span = TAIL; span <= MAX_TAIL; span *= 4) {
        const start = size <= WHOLE ? 0 : Math.max(0, size - span - 1)
        // Ask for one byte past the expected end to notice an append.
        // A normal read would make a second round trip to confirm EOF.
        const bytes = await file.readAt(start, size - start + 1, undefined, { allowShortRead: true })
        if (bytes.length !== size - start) {
          item.stat = undefined
          item.recorded = undefined
          item.rows = undefined
          return
        }
        const { recorded, latest } = inspect(bytes, start !== 0)
        if (Number.isFinite(latest)) item.latest = latest
        if (!start) {
          item.recorded = recorded ?? null
          return bytes
        }
        if (item.latest !== undefined) break
      }
    }
    if (needId && item.recorded === undefined && item.latest !== undefined && item.latest < threshold) {
      const head = await file.readAt(0, Math.min(size, HEAD))
      for (const row of records(head, false)) {
        if (row.sessionId) {
          item.recorded = row.sessionId
          break
        }
      }
    }
  } finally {
    await file.close()
  }
}

interface ScanOptions {
  files: StoreFileOps
  paths: string[]
  root: string
  sinceMs?: number
  concurrency: number
  status: { incomplete: boolean }
  cache?: UsageScanCache
  startFile: (file: FileUsage) => (line: Buffer) => void
}

/** Check old mtimes against the transcript (#1794, #2376, #2431).
 * Read live files once, collecting aliases as we parse their usage.
 * Resolve copied parent/subagent groups before the exact date filter. */
export async function scanUsageFiles({
  files, paths, root, sinceMs, concurrency, status, cache, startFile,
}: ScanOptions): Promise<Transcript[]> {
  function markIncomplete(item: Transcript) {
    // Retry this file on the next visit. A broken record in one transcript
    // must not force the workspace's other transcripts to be read again.
    status.incomplete = true
    item.stat = undefined
  }
  const started = Date.now()
  cache?.begin()
  const limit = pLimit(concurrency)
  const items: Transcript[] = paths.sort().map((path, order) => ({
    path, order, owner: transcriptSessionId(path, root),
  }))
  const live = new Set<string>()
  const threshold = sinceMs === undefined ? -Infinity : sinceMs - 86_400_000
  if (sinceMs !== undefined) {
    await Promise.all(items.map(item => limit(async () => {
      try {
        const stat = await files.stat(item.path)
        if (stat?.kind === 'file') {
          Object.assign(item, cache?.lookup(item.path, stat), { stat })
          if (stat.mtimeMs < threshold && (item.latest === undefined || item.latest < threshold)) return
        } else markIncomplete(item)
      } catch {
        markIncomplete(item)
      }
      live.add(item.owner)
    })))
  }

  const grouped = sinceMs !== undefined && items.some(item => !live.has(item.owner))
  async function read(item: Transcript, whole?: Uint8Array) {
    if (item.rows) return
    try {
      const rows: UsageRecord[] = []
      item.rows = rows
      const visit = startFile({
        order: item.order, owner: item.owner, rows, markIncomplete: () => markIncomplete(item),
      })
      const lines = whole ? linesOf(whole) : streamLines(files, item.path)
      for await (const line of lines) {
        if (sinceMs !== undefined && item.recorded === undefined) item.recorded = firstId(line)
        visit(line)
      }
      item.recorded ??= null
    } catch {
      markIncomplete(item)
    }
  }

  const needId = live.size > 0
  const pending: Transcript[] = []
  await Promise.all(items.map(item => {
    if (!grouped || live.has(item.owner)) return item.rows ? undefined : limit(() => read(item))
    if (item.latest !== undefined && (!needId || item.recorded !== undefined)) {
      pending.push(item)
      return
    }
    return limit(async () => {
      if (live.has(item.owner)) return read(item)
      let whole: Uint8Array | undefined
      try {
        whole = await probe(files, item, threshold, needId)
      } catch {
        markIncomplete(item)
        item.latest = undefined
      }
      if (item.latest === undefined || item.latest >= threshold) {
        live.add(item.owner)
        return read(item, whole)
      }
      pending.push(item)
    })
  }))

  if (pending.length && live.size) {
    // A long header can hide the first session id. Only old, unresolved
    // files need this fallback, and only if there is a live group to join.
    await Promise.all(pending.filter(item => item.recorded === undefined).map(item => limit(async () => {
      try {
        if (!needId) await probe(files, item, threshold, true)
        if (item.recorded !== undefined) return
        for await (const line of streamLines(files, item.path)) {
          const id = firstId(line)
          if (id) {
            item.recorded = id
            return
          }
        }
        item.recorded = null
      } catch {
        live.add(item.owner)
        markIncomplete(item)
      }
    })))
    const aliases = new Map<string, string[]>()
    for (const { recorded, owner } of items) {
      if (!recorded || recorded === owner) continue
      for (const [from, to] of [[recorded, owner], [owner, recorded]]) {
        const group = aliases.get(from)
        if (group) group.push(to)
        else aliases.set(from, [to])
      }
    }
    // Set iteration visits newly added ids too.
    for (const id of live) for (const alias of aliases.get(id) ?? []) live.add(alias)
    await Promise.all(pending.filter(item => live.has(item.owner)).map(item => limit(() => read(item))))
  }
  if (sinceMs !== undefined) cache?.remember(items, started)
  return grouped ? items.filter(item => live.has(item.owner)) : items
}
