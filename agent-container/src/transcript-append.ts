import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { z } from 'zod'

/** How much of the transcript's end is read first. A longer last entry (an attached image) widens it. */
const TAIL_BYTES = 1024 * 1024

/**
 * An entry of the conversation, as the CLI writes it: it names its parent and
 * says it is not a subagent's. Bookkeeping lines (a title, a summary) and the
 * notes the host adds for display carry neither, and are not the conversation.
 */
const conversationEntrySchema = z
  .object({
    uuid: z.string(),
    parentUuid: z.string().nullable(),
    isSidechain: z.literal(false),
    userType: z.string().optional(),
    entrypoint: z.string().optional(),
    cwd: z.string().optional(),
    version: z.string().optional(),
    gitBranch: z.string().optional(),
  })
  .loose()

/**
 * Write a message at the end of a transcript that no CLI holds, the way the
 * CLI writes one that asks nothing of the agent: a user entry that follows the
 * conversation's last entry, so the agent reads it with its next turn. People
 * talking to each other do not wait on the agent's process, or start it.
 *
 * Synchronous: the read and the write are one step, so a CLI that starts once
 * the caller has looked reads the entry.
 */
export function appendUserEntry(path: string, sessionId: string, text: string, uuid: string = randomUUID()): void {
  const file = fs.openSync(path, 'r')
  try {
    const size = fs.fstatSync(file).size
    for (let window = TAIL_BYTES; ; window *= 8) {
      const start = Math.max(0, size - window)
      const read = Buffer.alloc(size - start)
      fs.readSync(file, read, 0, read.length, start)
      const lines = read.toString('utf8').split('\n')
      // The first line of a window that does not start the file is cut in two.
      for (let index = lines.length - 1; index >= (start > 0 ? 1 : 0); index--) {
        let raw: unknown
        try { raw = JSON.parse(lines[index]) } catch { continue }
        const last = conversationEntrySchema.safeParse(raw)
        if (!last.success) continue
        const entry = {
          parentUuid: last.data.uuid,
          isSidechain: false,
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text }] },
          uuid,
          timestamp: new Date().toISOString(),
          promptSource: 'sdk',
          queueTranscriptOnly: true,
          userType: last.data.userType,
          entrypoint: last.data.entrypoint,
          cwd: last.data.cwd,
          sessionId,
          version: last.data.version,
          gitBranch: last.data.gitBranch,
        }
        // Appended, so it lands at the end whatever else was added meanwhile. A
        // last line still without its newline must not be joined to this one.
        fs.appendFileSync(path, `${lines.at(-1) === '' ? '' : '\n'}${JSON.stringify(entry)}\n`)
        return
      }
      if (start === 0) throw new Error(`Session ${sessionId} has no conversation to add a message to`)
    }
  } finally {
    fs.closeSync(file)
  }
}
