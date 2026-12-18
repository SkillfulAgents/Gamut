import type { ApiMessage, ApiMessageOrBoundary } from '@shared/lib/types/api'
import { parseSenderPrefix } from '@shared/lib/utils/sender-prefix'

/**
 * Optimistic local copy of a user message that has been POSTed to the server
 * but not yet observed in the persisted transcript.
 *
 * `localId` is a client-side correlation id: it is the stable render key and
 * the handle used to update/remove the entry. `uuid` is the server-assigned
 * message id (returned by the POST response); the server generates it (never
 * the client — it keys the messageAuthor attribution row) and forwards it to
 * the container where it becomes the JSONL entry id, so the optimistic copy
 * is materialized by exact id match once the message shows up in fetched
 * messages. Mid-turn (queued) messages are re-id'd by the CLI on enqueue and
 * fall back to text+time matching.
 */
export interface PendingMessage {
  localId: string
  /** Server-assigned message uuid; set when the POST response arrives. */
  uuid?: string
  text: string
  sentAt: number
  /**
   * Sent while the agent was mid-turn. The message is buffered by the agent
   * loop (SDK streaming input) and rendered as a "queued" ghost until the
   * agent picks it up and it materializes in the transcript.
   */
  queued?: boolean
  sender?: { id: string; name: string; email: string; image?: string | null; avatarColor?: string | null }
}

/** The transcript entry is this send, or a turn the runtime merged it into. */
export function carriesSend(item: { id: string; mergedSendUuids?: string[] }, uuid: string): boolean {
  return item.id === uuid || !!item.mergedSendUuids?.includes(uuid)
}

/** A transcript entry carries `sent` (trimmed) as typed, or behind the sender prefix a shared agent receives. */
export function isSentText(transcriptText: string | undefined, sent: string): boolean {
  const text = transcriptText?.trim() ?? ''
  return text === sent || parseSenderPrefix(text).cleanText.trim() === sent
}

/**
 * Whether the transcript already holds the answer the stream is showing, so it
 * is not drawn twice: the stream keeps an answer's text until the next starts.
 */
export function isStreamedTextPersisted(messages: readonly ApiMessageOrBoundary[] | undefined, streamingMessage: string | null | undefined): boolean {
  const lastAssistantMessage = messages?.findLast((message): message is ApiMessage => message.type === 'assistant')
  const persistedText = lastAssistantMessage?.content?.text?.trim()
  const streamingText = streamingMessage?.trim()
  // Both must be non-empty to compare. Either may be the shorter: the stream can lag the persisted message or run ahead of it.
  if (!persistedText || !streamingText) return false
  return persistedText.startsWith(streamingText) || streamingText.startsWith(persistedText)
}

/** True for user messages that start a new turn — queued (mid-turn) messages don't end the turn they appear in. */
export function isTurnStartingUserMessage(m: { type: string; queued?: boolean }): boolean {
  return m.type === 'user' && !m.queued
}
