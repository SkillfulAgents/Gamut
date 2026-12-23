import pLimit from 'p-limit'
import { streamLines } from '../agent-actor/jsonl-files'
import type { OpenFile, StoreFileOps } from '../agent-actor/types'
import { workspaceBasename } from '../agent-actor/workspace-path'
import { transcriptProbeSchema } from './usage-transcript-schema'

/** The normal root is the agent's project. Imported Claude directories
 * have an extra project-name component under projects/. */
export function transcriptSessionId(path: string, root: string): string {
  const parts = path.slice(root ? root.length + 1 : 0).split('/')
  const first = workspaceBasename(root) === 'projects' ? 1 : 0
  const subagents = parts.indexOf('subagents', first + 1)
  if (subagents > first) return parts[subagents - 1]
  if (parts.length > first + 1) return parts[parts.length - 2]
  return parts[parts.length - 1].replace(/\.jsonl$/, '')
}

const HEAD = 64 * 1024
const TAIL = 16 * 1024
const MAX_TAIL = 1024 * 1024

function* records(bytes: Uint8Array, partialStart: boolean) {
  const lines = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8').split('\n')
  for (let i = partialStart ? 1 : 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      yield transcriptProbeSchema.parse(JSON.parse(line))
    } catch {
      // A truncated or oversized row is not evidence of an old date.
    }
  }
}

async function reachesWindow(file: OpenFile, size: number, threshold: number, head: Uint8Array) {
  // Restores, moves and clock skew can all leave mtime behind the data.
  // Check complete rows, backing up over undated trailers. For a very
  // long line or an inconclusive read, let the streaming parser decide.
  for (let span = TAIL; span <= MAX_TAIL; span *= 4) {
    // Include the preceding byte so an exact line boundary is recognized.
    const start = size <= head.length ? 0 : Math.max(0, size - span - 1)
    const bytes = size <= head.length ? head : await file.readAt(start, size - start)
    if (bytes.length !== size - start) return true
    let dated = false
    for (const row of records(bytes, start !== 0)) {
      for (const stamp of [row.timestamp, row.data?.message.timestamp]) {
        if (!stamp) continue
        const time = Date.parse(stamp)
        if (time >= threshold) return true
        if (Number.isFinite(time)) dated = true
      }
    }
    if (dated) return false
    if (start === 0) break
  }
  return true
}

/** Pruning is by whole session (#1794, #2376, #2431). A recent sidechain
 * can replay a request in an old parent. Resolve all path and recorded id
 * aliases before excluding anything, then apply the exact cutoff after
 * deduplication in the loader. Never require a working probe to read a log. */
export async function filesSince(
  files: StoreFileOps, paths: string[], root: string, sinceMs: number,
  concurrency: number, markIncomplete: () => void,
): Promise<string[]> {
  const threshold = sinceMs - 86_400_000
  const limit = pLimit(concurrency)
  const candidates = await Promise.all(paths.map(path => limit(async () => {
    try {
      const stat = await files.stat(path)
      if (stat?.kind === 'file') return stat.mtimeMs < threshold
    } catch {
      // A failed stat need not prevent a full read.
    }
    markIncomplete()
    return false
  })))
  if (!candidates.some(Boolean)) return paths

  const live = new Set<string>()
  const aliases = new Map<string, string[]>()
  const sessions = paths.map(path => transcriptSessionId(path, root))
  const longHeaders: number[] = []
  function link(a: string, b: string) {
    if (a === b) return
    for (const [from, to] of [[a, b], [b, a]]) {
      const group = aliases.get(from)
      if (group) group.push(to)
      else aliases.set(from, [to])
    }
  }

  await Promise.all(paths.map((path, i) => limit(async () => {
    const session = sessions[i]
    try {
      const file = await files.open(path)
      try {
        const size = await file.size()
        const head = await file.readAt(0, Math.min(HEAD, size))
        let recorded: string | undefined
        for (const { sessionId } of records(head, false)) {
          if (!sessionId) continue
          recorded = sessionId
          break
        }
        if (recorded) link(recorded, session)
        else if (size > head.length) longHeaders.push(i)
        if (candidates[i] && !await reachesWindow(file, size, threshold, head)) return
      } finally {
        await file.close()
      }
    } catch {
      markIncomplete()
    }
    live.add(session)
  })))

  if (!live.size) return []
  // Most transcripts name their session in the first line. A large
  // preamble warrants a longer search only when grouping can change the
  // result. Use the same bounded streaming reader as the usage scan.
  if (sessions.some(id => !live.has(id))) {
    await Promise.all(longHeaders.map(i => limit(async () => {
      try {
        for await (const line of streamLines(files, paths[i])) {
          if (!line.includes('sessionId') && !line.includes('\\u00')) continue
          const id = records(line, false).next().value?.sessionId
          if (!id) continue
          link(id, sessions[i])
          break
        }
      } catch {
        live.add(sessions[i])
        markIncomplete()
      }
    })))
  }

  // Set iteration visits newly added ids too, so renamed copies can form
  // a chain of arbitrary length without an order-dependent second pass.
  for (const id of live) {
    for (const alias of aliases.get(id) ?? []) live.add(alias)
  }
  return paths.filter((_, i) => live.has(sessions[i]))
}
