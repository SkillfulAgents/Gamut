import { z } from 'zod'
import type { JsonlMessageEntry } from '@shared/lib/types/agent'

const uuid = z.string().uuid()
const prefix = '<!-- gamut-send '

export function hasSendMarker(text: string): boolean {
  return text.startsWith(prefix)
}

// The SDK assigns a fresh source_uuid when it picks up steering. Preserve
// the original host correlation ID so a queued send still joins its author
// row. The ID never selects a person directly. The lookup is session-scoped.
export function tagSessionSend(id: string, text: string, track = true) {
  // Wrap a literal leading marker too. The reader consumes exactly one
  // server-issued id, even when someone pastes a whole previous prompt.
  if (!track && !hasSendMarker(text)) return text
  return prefix + id + ' -->\n' + text
}

export function restoreSessionSend(row: JsonlMessageEntry): JsonlMessageEntry {
  if (row.type !== 'user' || row.forkedFrom) return row
  const content = row.message?.content
  const text = typeof content === 'string' ? content : content?.[0]?.type === 'text' ? content[0].text : undefined
  if (!text || !hasSendMarker(text)) return row
  const match = text.match(/^<!-- gamut-send ([\da-f-]{36}) -->\n/)
  if (!match || !uuid.safeParse(match[1]).success) return row
  if (!row.isQueuedCommand && match[1] !== row.uuid) return row
  const clean = text.slice(match[0].length)
  return {
    ...row,
    uuid: match[1],
    message: {
      ...row.message,
      content: typeof content === 'string' ? clean : [{ type: 'text', text: clean }, ...content.slice(1)],
    },
  }
}
