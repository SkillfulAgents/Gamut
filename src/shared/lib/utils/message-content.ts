import type { JsonlMessageEntry } from '@shared/lib/types/agent'
import type { ApiMessageContent } from '@shared/lib/types/api'

/**
 * The text of a transcript entry. The SDK keeps the queued sends it merged into
 * one turn as separate text blocks: their boundaries are kept as offsets, so
 * the transcript is not sent twice (see `splitSends`).
 */
export function messageTextContent(entry: JsonlMessageEntry): ApiMessageContent {
  const { content } = entry.message
  if (typeof content === 'string') return { text: content }
  const result: ApiMessageContent = { text: '' }
  const merged = entry.type === 'user' && entry.mergedSendUuids?.length
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) continue
      if (merged && result.text) (result.sendOffsets ??= []).push(result.text.length)
      result.text += block.text
    }
  }
  return result
}

/** The text of each send in a turn, as sent. */
export function splitSends({ text, sendOffsets }: ApiMessageContent): string[] {
  if (!sendOffsets?.length) return [text]
  let start = 0
  return [...sendOffsets, text.length].map(end => {
    const block = text.slice(start, end)
    start = end
    return end < text.length ? block.replace(/\n$/, '') : block
  })
}

/**
 * Parse a user message that may contain SDK-injected slash command XML tags.
 *
 * Claude Code SDK injects slash commands as user messages with XML markup:
 * - Command invocation: `<command-name>X</command-name>` optionally with `<command-args>Y</command-args>`
 * - Command output: `<local-command-stdout>...</local-command-stdout>`
 *
 * `text` is what the transcript shows for it: the command as it was typed, or its output.
 */
export function parseCommandMessage(content: ApiMessageContent): { type: 'slash-command' | 'command-output'; text: string } | null {
  // The markup is a whole message, never one of several merged sends.
  if (content.sendOffsets) return null
  const trimmed = content.text.trim()

  // Match <local-command-stdout>...</local-command-stdout>
  const stdoutMatch = trimmed.match(/^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/)
  if (stdoutMatch) return { type: 'command-output', text: stdoutMatch[1] }

  // Match command invocations — tags can appear in any order:
  // <command-name>, <command-message>, <command-args>
  // Only <command-name> is required; the others are optional.
  const nameMatch = trimmed.match(/<command-name>\/?([^<]+)<\/command-name>/)
  if (!nameMatch) return null

  // Verify the entire text is only these XML tags (no other content)
  const stripped = trimmed
    .replace(/<command-name>[^<]*<\/command-name>/g, '')
    .replace(/<command-message>[^<]*<\/command-message>/g, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, '')
    .trim()
  if (stripped !== '') return null

  const args = trimmed.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim()
  return { type: 'slash-command', text: args ? `/${nameMatch[1]} ${args}` : `/${nameMatch[1]}` }
}
