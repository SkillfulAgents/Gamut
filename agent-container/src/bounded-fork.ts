import { open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { forkSession, type SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { verifyForkBoundary } from './fork-timestamps'

const entrySchema = z
  .object({ type: z.string(), uuid: z.string().optional(), timestamp: z.string().optional() })
  .loose()

/**
 * The default SDK store writes a randomly named transcript before it returns
 * its ID. That leaves a window for directory discovery to list an unowned fork.
 * Use the SDK store adapter so the only file written is the one already reserved
 * by the host. The SDK still owns message IDs, parent links and fork provenance.
 */
export async function writeBoundedFork(dir: string, cwd: string, source: string, boundary: string, target: string) {
  const times = new Map<string, string>()
  const copy: string[] = []
  const result = await forkSession(source, {
    dir: cwd,
    upToMessageId: boundary,
    sessionStore: {
      async load(key) {
        if (key.sessionId !== source || key.subpath) return null
        const entries: SessionStoreEntry[] = []
        const content = await readFile(join(dir, source + '.jsonl'), 'utf8')
        for (const line of content.split('\n')) {
          if (!line.trim()) continue
          // A line that does not parse is not part of the conversation: the CLI skips it too.
          let raw: unknown
          try { raw = JSON.parse(line) } catch { continue }
          const parsed = entrySchema.safeParse(raw)
          if (!parsed.success) continue
          const entry = parsed.data
          entries.push(entry)
          if (entry.uuid && entry.timestamp) times.set(entry.uuid, entry.timestamp)
          // Exclude later bookkeeping too. The parent may be appending a partial line.
          if (entry.uuid === boundary && entry.type === 'assistant') return entries
        }
        throw new Error('The requested answer is no longer available')
      },
      async append(key, entries) {
        if (key.sessionId === source || key.subpath) throw new Error('Invalid fork destination')
        for (const entry of entries) {
          const from = entry.forkedFrom
          const timestamp =
            from && typeof from === 'object' && 'messageUuid' in from && typeof from.messageUuid === 'string'
              ? times.get(from.messageUuid)
              : undefined
          copy.push(JSON.stringify({ ...entry, sessionId: target, ...(timestamp ? { timestamp } : {}) }))
        }
      },
    },
  })
  if (!result.sessionId || !copy.length) throw new Error('Empty SDK fork')
  const transcript = copy.join('\n') + '\n'
  verifyForkBoundary(transcript, source, boundary)
  const path = join(dir, target + '.jsonl')
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(transcript)
  } catch (error) {
    await unlink(path).catch(() => {})
    throw error
  } finally {
    await file.close()
  }
}
