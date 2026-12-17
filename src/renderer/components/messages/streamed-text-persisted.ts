import type { ApiMessageOrBoundary } from '@shared/lib/types/api'

/**
 * Whether the transcript already holds the text the stream still carries, so
 * a list draws that text once.
 *
 * The stream keeps an answer's text until the next answer starts, and other
 * rows can land after the answer in the meantime (a queued reply the agent
 * picks up, a stop marker). So the text is matched against the last assistant
 * row, never against the last row.
 */
export function isStreamedTextAlreadyPersisted(
  messages: readonly ApiMessageOrBoundary[] | undefined,
  streamingMessage: string | null | undefined,
): boolean {
  if (!streamingMessage || !messages?.length) return false

  // Backward scan: this runs on every streaming delta, so it must not copy the array.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type !== 'assistant') continue

    const content = message.content as { text?: string } | undefined
    const persistedText = content?.text?.trim() || ''
    const streamingText = streamingMessage.trim()
    if (!persistedText || !streamingText) return false

    // Either text may be the shorter one: the stream can lag the saved row or run ahead of it.
    return persistedText.startsWith(streamingText) || streamingText.startsWith(persistedText)
  }
  return false
}
