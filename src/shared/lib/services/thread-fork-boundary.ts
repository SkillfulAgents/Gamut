/**
 * Where a thread's copy of its parent session ends.
 *
 * A thread is a fork of the parent through the turn that holds the message it
 * is about, so the agent's last context in the thread is that message. Pure
 * and import-light: the agent's actor runs it over the parent's transcript as
 * it streams, and stops reading at the end of that turn.
 */
import { z } from 'zod'
import { stripMarkdownPreview } from '@shared/lib/markdown-preview'
import type { JsonlMessageEntry, JsonlSystemEntry } from '@shared/lib/types/agent'
import { isToolResultOnlyMessage } from '@shared/lib/utils/message-transform'
import { SYNTHETIC_MODEL } from '@shared/lib/utils/synthetic-message'
import { userRequestText } from '@shared/lib/utils/user-request-text'

/** A transcript row as the walk reads it: the fields the CLI writes that the display types leave out. */
export type ThreadBoundaryEntry =
  | JsonlSystemEntry
  | (JsonlMessageEntry & { isMeta?: boolean; isSidechain?: boolean })

export type ThreadForkBoundary =
  /**
   * Fork through `upToMessageId`, a transcript uuid. `anchorText` names the thread.
   * `endsAtUnansweredRequest`: the copy ends at the anchor inside a turn the
   * agent was asked for and has not finished, so nothing in the copy says the
   * request is already being carried out.
   */
  | { kind: 'found'; upToMessageId: string; anchorText: string; endsAtUnansweredRequest: boolean }
  /** The message is not in the session. */
  | { kind: 'anchor-missing' }
  /** The message's turn has not finished, and the copy cannot end with the message itself. */
  | { kind: 'not-ready' }

const ANCHOR_TEXT_MAX = 80
// The container forks only through a uuid, and a row the host appended itself may carry another id.
const transcriptUuid = z.string().uuid()

function rowText(row: JsonlMessageEntry): string {
  if (row.type === 'user') return userRequestText(row) ?? ''
  const { content } = row.message
  if (typeof content === 'string') return content
  return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
}

/** One plain line: the name is shown as a title, which draws no markdown. */
function shortened(text: string): string {
  const line = stripMarkdownPreview(text)
  return line.length <= ANCHOR_TEXT_MAX ? line : `${line.slice(0, ANCHOR_TEXT_MAX - 1).trimEnd()}…`
}

type MessageRow = Exclude<ThreadBoundaryEntry, JsonlSystemEntry>

/**
 * A message someone sent, in the row the CLI wrote for it. Not a tool's
 * result, a note the CLI adds or a compaction summary; and not a message
 * queued into a running turn, which the CLI keeps under another id.
 */
function isSentMessage(row: MessageRow): boolean {
  return row.type === 'user' && !row.isQueuedCommand && !row.isMeta && !row.isCompactSummary && !isToolResultOnlyMessage(row)
}

/** A sent message that asks the agent for a turn. One written for people only asks for none, so it ends none either. */
function startsTurn(row: MessageRow): boolean {
  return isSentMessage(row) && !row.queueTranscriptOnly
}

/** An answer that ended its turn. One cut short by a stop, a crash or an error never has such a row. */
function finishesTurn(row: MessageRow): boolean {
  return row.type === 'assistant' &&
    row.message.stop_reason === 'end_turn' &&
    !row.isMeta && !row.error && !row.isApiErrorMessage && row.message.model !== SYNTHETIC_MODEL
}

/**
 * The rule, in one pass over the transcript, looking only at the turn that
 * holds the anchor:
 *
 * - The turn finished: the copy ends with the last row of the answer that
 *   ended it (the CLI writes an answer's blocks as rows of their own).
 * - It has not (running, stopped or failed) and the anchor is a message
 *   someone sent, the prompt that started it or one for people only: the copy
 *   ends with that message.
 * - Anything else is refused: a copy that ended inside an unfinished turn
 *   would resume into half an answer.
 *
 * A later turn never decides: the copy would hold what was said after the
 * message.
 */
export async function findThreadForkBoundary(
  entries: AsyncIterable<ThreadBoundaryEntry> | Iterable<ThreadBoundaryEntry>,
  anchorMessageUuid: string,
): Promise<ThreadForkBoundary> {
  let anchor: { messageId: string | undefined; sentRow: string | undefined } | undefined
  let turnEnd: { uuid: string; messageId: string | undefined } | undefined
  let anchorText = ''
  // As of the anchor: whether the agent was asked for a turn that no answer has ended.
  let requestOpen = false

  for await (const row of entries) {
    if (row.type === 'system' || row.isSidechain) continue
    const messageId = row.type === 'assistant' ? row.message.id : undefined
    // Several sends delivered as one user turn share a row: any of their ids names it.
    const isAnchorRow = row.uuid === anchorMessageUuid || !!row.mergedSendUuids?.includes(anchorMessageUuid)
    if (!anchor) {
      if (startsTurn(row)) requestOpen = true
      else if (finishesTurn(row)) requestOpen = false
      if (!isAnchorRow) continue
      anchor = { messageId, sentRow: isSentMessage(row) ? row.uuid : undefined }
    } else if (row.type === 'user' ? startsTurn(row) : turnEnd && (messageId !== turnEnd.messageId || !messageId)) {
      // The turn is over at the next prompt, and its answer at the next answer.
      break
    }
    // The message list shows an answer under its first row, which may hold no text of its own.
    const ofAnchor = isAnchorRow || (messageId !== undefined && messageId === anchor.messageId)
    if (ofAnchor && anchorText.length < ANCHOR_TEXT_MAX) anchorText += rowText(row)
    if (finishesTurn(row)) turnEnd = { uuid: row.uuid, messageId }
  }

  if (!anchor) return { kind: 'anchor-missing' }
  const upToMessageId = turnEnd?.uuid ?? anchor.sentRow
  if (!upToMessageId || !transcriptUuid.safeParse(upToMessageId).success) return { kind: 'not-ready' }
  // Not a message for people only that was sent after the last answer: it leaves no request open.
  return { kind: 'found', upToMessageId, anchorText: shortened(anchorText), endsAtUnansweredRequest: !turnEnd && requestOpen }
}
