/**
 * Where a thread's copy of its parent session ends.
 *
 * A thread is a fork of the parent through the end of the turn that holds the
 * message it is about, so the agent's last context in the thread is that
 * message. Pure and import-light: the agent's actor runs it over the parent's
 * transcript as it streams, and stops reading at the boundary.
 */
import { z } from 'zod'
import { stripMarkdownPreview } from '@shared/lib/markdown-preview'
import type { JsonlMessageEntry, JsonlSystemEntry } from '@shared/lib/types/agent'
import { SYNTHETIC_MODEL } from '@shared/lib/utils/synthetic-message'
import { userRequestText } from '@shared/lib/utils/user-request-text'

/** A transcript row as the walk reads it: the fields the CLI writes that the display types leave out. */
export type ThreadBoundaryEntry =
  | JsonlSystemEntry
  | (JsonlMessageEntry & { isMeta?: boolean; isSidechain?: boolean })

export type ThreadForkBoundary =
  /** Fork through `upToMessageId`, a transcript uuid of an assistant row. `anchorText` names the thread. */
  | { kind: 'found'; upToMessageId: string; anchorText: string }
  /** The message is not in the session. */
  | { kind: 'anchor-missing' }
  /** No finished answer to fork through yet: the anchor's answer is still being written, or none ever finished. */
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

/**
 * The rule, in one pass over the transcript:
 *
 * - A safe boundary is an assistant row that ended its turn (`end_turn`) with
 *   no tool call unanswered. A fork that ends anywhere else resumes into a
 *   half-finished turn.
 * - Use the first safe boundary at or after the anchor, through the last row
 *   of that answer (the CLI writes an answer's blocks as rows of their own).
 * - With none, use the latest one before the anchor: the anchor's turn was
 *   stopped or failed, and the copy ends before it.
 * - With none at all, or while the anchor is an answer of a turn still
 *   running, there is nothing to fork through yet.
 */
export async function findThreadForkBoundary(
  entries: AsyncIterable<ThreadBoundaryEntry> | Iterable<ThreadBoundaryEntry>,
  anchorMessageUuid: string,
  options: { sessionIsRunning: boolean },
): Promise<ThreadForkBoundary> {
  const unanswered = new Set<string>()
  let before: string | undefined
  let after: { uuid: string; messageId: string | undefined } | undefined
  let anchor: { type: 'user' | 'assistant'; messageId: string | undefined } | undefined
  let anchorText = ''

  for await (const row of entries) {
    if (row.type === 'system') {
      // What follows a compaction starts from its summary: a call left open before it is not part of that context.
      if (row.subtype === 'compact_boundary') unanswered.clear()
      continue
    }
    if (row.isSidechain) continue
    const messageId = row.type === 'assistant' ? row.message.id : undefined
    // The answer is complete once another answer or a new prompt follows it;
    // a message queued while it was written can sit between its rows.
    if (after && (row.type === 'assistant' ? messageId !== after.messageId || !messageId : !row.isQueuedCommand)) break

    if (Array.isArray(row.message.content)) {
      for (const block of row.message.content) {
        if (block.type === 'tool_use') unanswered.add(block.id)
        if (block.type === 'tool_result') unanswered.delete(block.tool_use_id)
      }
    }

    // Several sends delivered as one user turn share a row: any of their ids names it.
    const isAnchorRow = row.uuid === anchorMessageUuid || !!row.mergedSendUuids?.includes(anchorMessageUuid)
    if (!anchor && isAnchorRow) anchor = { type: row.type, messageId }
    // The message list shows an answer under its first row, which may hold no text of its own.
    const ofAnchor = anchor && (isAnchorRow || (messageId !== undefined && messageId === anchor.messageId))
    if (ofAnchor && anchorText.length < ANCHOR_TEXT_MAX) anchorText += rowText(row)

    const safe =
      row.type === 'assistant' &&
      row.message.stop_reason === 'end_turn' &&
      unanswered.size === 0 &&
      !row.isMeta && !row.error && !row.isApiErrorMessage && row.message.model !== SYNTHETIC_MODEL &&
      transcriptUuid.safeParse(row.uuid).success
    if (!safe) continue
    if (anchor) after = { uuid: row.uuid, messageId }
    else before = row.uuid
  }

  if (!anchor) return { kind: 'anchor-missing' }
  const found = (upToMessageId: string): ThreadForkBoundary => ({ kind: 'found', upToMessageId, anchorText: shortened(anchorText) })
  if (after) return found(after.uuid)
  if (anchor.type === 'assistant' && options.sessionIsRunning) return { kind: 'not-ready' }
  return before ? found(before) : { kind: 'not-ready' }
}
