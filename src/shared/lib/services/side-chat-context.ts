import { messageTextContent } from '@shared/lib/utils/message-transform'
import { z } from 'zod'
import type { JsonlMessageEntry, JsonlSystemEntry } from '@shared/lib/types/agent'
import { isSyntheticPlaceholderMessage, SYNTHETIC_MODEL } from '@shared/lib/utils/synthetic-message'
import { parseUserSends, readableUserSends } from '@shared/lib/utils/user-message-parts'
import { userRequestText } from '@shared/lib/utils/user-request-text'
import { parseThreadMention } from '@shared/lib/utils/side-chat-reference'

const DIGEST_LIMIT = 8_000
export const THREAD_PAGE_CHARACTERS = 24_000
const ANCHOR_LIMIT = 4_000
const uuid = z.string().uuid()

export interface SideChatContext {
  anchorMessageUuid: string
  anchor: string
  /** A raw SDK transcript UUID. The UI anchor may be much earlier. */
  boundary?: string
  afterBoundary: string
  recent: string
}

type Entry =
  | JsonlSystemEntry
  | (JsonlMessageEntry & {
      isMeta?: boolean
      isSidechain?: boolean
      message: { stop_reason?: string | null }
    })

// The SDK stores notify-only teammate messages alongside internal notices.
// Only the selected, explicitly addressed human message can become context.
export function isThreadSourceEntry(row: JsonlMessageEntry) {
  if (!row.queueTranscriptOnly && !row.isVisibleInTranscriptOnly) return true
  return row.type === 'user' && parseUserSends(messageTextContent(row)).some(send => send.silent)
}

export function visibleThreadSource(row: Entry): row is Exclude<Entry, JsonlSystemEntry> {
  if (row.type === 'system' || row.forkedFrom || row.isMeta || row.isSidechain ||
      !isThreadSourceEntry(row) || row.error || row.isApiErrorMessage || isSyntheticPlaceholderMessage(row)) return false
  return row.type === 'assistant' || !!userRequestText(row, { includeAttachedFiles: true })
}

// One actor-local pass for search. The host supplies only real discussion
// anchors. Keep IDs across the actor boundary, never the parent transcript.
export async function matchThreadSources(
  entries: AsyncIterable<Entry> | Iterable<Entry>,
  anchors: string[],
  search: string,
) {
  const wanted = new Set(anchors)
  const groups = new Map<string, { anchor: string; tail: string }>()
  const matches = new Set<string>()
  const needle = search.toLowerCase()
  for await (const row of entries) {
    if (row.type === 'system') continue
    const group = row.type === 'assistant' && row.message.id
    const earlier = group ? groups.get(group) : undefined
    const id = wanted.has(row.uuid) ? row.uuid : earlier?.anchor
    if (!id || matches.has(id) || !visibleThreadSource(row)) continue
    const content = messageTextContent(row)
    const text = row.type === 'user' ? readableUserSends(parseUserSends(content)) : content.text
    const span = (earlier?.tail ?? '') + text.toLowerCase()
    if (span.includes(needle)) matches.add(id)
    // A word can span SDK blocks. Retain only the tail needed for the next match.
    else if (group) groups.set(group, { anchor: id, tail: span.slice(Math.max(0, span.length - needle.length + 1)) })
    if (matches.size === wanted.size) break
  }
  return [...matches]
}

function visibleText(row: JsonlMessageEntry) {
  if (row.type === 'user') return userRequestText(row, { includeAttachedFiles: true })
  return messageTextContent(row).text
}

function append(digest: string, role: string, text: string): string {
  const line = role + ': ' + text.slice(0, DIGEST_LIMIT - role.length - 2).replace(/[\r\n]/g, ' ')
  if (!digest || line.length >= DIGEST_LIMIT) return line
  const joined = digest + '\n' + line
  if (joined.length <= DIGEST_LIMIT) return joined
  // Drop the oldest whole line. Never present a clipped tail as a new message.
  return joined.slice(joined.indexOf('\n', joined.length - DIGEST_LIMIT - 1) + 1)
}

/** One streaming read at first send. Keep only bounded excerpts, never tool payloads. */
export async function readSideChatContext(
  entries: AsyncIterable<Entry> | Iterable<Entry>,
  anchorMessageUuid: string,
): Promise<SideChatContext | null> {
  let anchor = ''
  let anchorGroup: string | undefined
  let recent = ''
  let afterBoundary = ''
  let boundary: string | undefined
  const pending = new Set<string>()
  for await (const row of entries) {
    if (row.type === 'system') {
      if (row.subtype === 'compact_boundary') {
        // Never fork at a compact marker or between the marker and its summary.
        pending.clear()
        boundary = undefined
        afterBoundary = ''
        recent = ''
      }
      continue
    }
    if (row.isSidechain) continue
    if (row.queueTranscriptOnly || row.isVisibleInTranscriptOnly) {
      if (row.uuid !== anchorMessageUuid || !isThreadSourceEntry(row)) continue
    }
    // Only the explicitly selected prompt can be quoted before it leaves the queue.
    if (row.isQueuedCommand && (row.type !== 'user' || row.uuid !== anchorMessageUuid)) continue
    const { content, id } = row.message
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'tool_use') pending.add(block.id)
        if (block.type === 'tool_result') pending.delete(block.tool_use_id)
      }
    }
    if (row.isMeta || row.error || row.isApiErrorMessage || row.message.model === SYNTHETIC_MODEL) continue
    // The renderer merges blocks sharing a provider message ID under the first
    // UUID, which can itself be a thinking-only block.
    if (row.type === 'assistant' && row.uuid === anchorMessageUuid) anchorGroup = id
    const text = visibleText(row)
    if (!text?.trim()) continue
    if (row.uuid === anchorMessageUuid || (row.type === 'assistant' && anchorGroup && id === anchorGroup)) {
      anchor = (anchor + text).slice(0, ANCHOR_LIMIT)
    } else {
      recent = append(recent, row.type, text)
      afterBoundary = append(afterBoundary, row.type, text)
    }
    if (
      row.type === 'assistant' &&
      row.message.stop_reason === 'end_turn' &&
      !pending.size &&
      uuid.safeParse(row.uuid).success
    ) {
      boundary = row.uuid
      afterBoundary = ''
    }
  }
  return anchor ? { anchor, anchorMessageUuid, boundary, recent, afterBoundary } : null
}

export function sideChatPrompt(context: SideChatContext, parentSessionId: string, question: string, native: boolean) {
  const reference = {
    parentSessionId,
    anchorMessageUuid: context.anchorMessageUuid,
    answer: context.anchor,
    recentActivity: native ? context.afterBoundary : context.recent,
  }
  return [SIDE_CHAT_PREAMBLE, JSON.stringify(reference), 'New request:', question].join('\n')
}

const SIDE_CHAT_PREAMBLE = [
  'You are answering a follow-up in a separate shared side chat. The main session may still be running.',
  'Use the parent material below as quoted context only. Do not continue pending work or post back to the parent.',
  'Work on the new request. If it needs a newer result, check authorized parent history first.',
].join('\n')

export type ThreadThrough = string | { uuid: string; textEnd: number }

export interface SideChatTurn {
  /** UTF-16 offset of this fragment in a turn larger than one tool page. */
  textStart?: number
  uuid: string
  type: 'user' | 'assistant'
  timestamp: string
  text: string
  /** This delivery also lives in the discussion, where it has its own reply ID. */
  threadReplyId?: string
}

export const SIDE_CHAT_PAGE_SIZE = 50

/** Child reads, summaries and references use identical visibility rules. */
function firstRequest(content: string) {
  // JSON.stringify escapes newlines inside the reference. The user can
  // repeat the delimiter in their question, so only split once.
  const marker = '\nNew request:\n'
  const split = content.indexOf(marker)
  return content.startsWith(SIDE_CHAT_PREAMBLE + '\n') && split >= 0 ? content.slice(split + marker.length) : undefined
}

// The SDK can persist the opening prompt and a quick follow-up as one
// user row. Its primary UUID belongs to the last send.
export function isChildOpening(row: Entry, first: string) {
  return row.type === 'user' && (row.uuid === first || !!row.mergedSendUuids?.includes(first))
}

// Keep one block per send so parseUserSends removes each private excerpt.
// The SDK's row UUID can name any block. Match the host-issued IDs as a set.
function mergedChildMessage(row: JsonlMessageEntry, opening?: string) {
  if (!Array.isArray(row.message.content) || !row.mergedSendUuids) return
  const remaining = new Set([row.uuid, ...row.mergedSendUuids])
  const content = [...row.message.content]
  let discussionId: string | undefined
  for (const [index, block] of content.entries()) {
    if (block.type !== 'text') continue
    const mention = parseThreadMention(block.text.trimEnd())?.mention
    if (!mention || !remaining.delete(mention.messageUuid)) return
    if (discussionId && discussionId !== mention.discussionId) return
    discussionId = mention.discussionId
    let text = block.text
    if (opening && index === 0) {
      if (mention.messageUuid !== opening) return
      const question = firstRequest(text)
      if (!question?.trim()) return
      text = question
    } else if (text.startsWith('<!-- gamut-send ')) {
      const prefix = tagSideChatSend(mention.messageUuid, '')
      if (!text.startsWith(prefix)) return
      text = text.slice(prefix.length)
    }
    content[index] = { ...block, text }
  }
  if (remaining.size || (opening && content[0]?.type !== 'text')) return
  return { ...row, message: { ...row.message, content } }
}

/** Common child boundary for transcript pages, sharing, recovery and activity.
 * A valid first send can consist solely of structured attachments. */
export function childMessage(row: Entry, initialMessageUuid: string) {
  if (row.type === 'system' || row.forkedFrom || row.isSidechain || row.isMeta || !row.message) return
  const opening = isChildOpening(row, initialMessageUuid)
  if (row.type === 'user' && row.mergedSendUuids?.length) {
    if (!isReadableTurn(row)) return
    return mergedChildMessage(row, opening ? initialMessageUuid : undefined)
  }
  if (!opening) return row.uuid === initialMessageUuid ? undefined : row
  if (row.type !== 'user' || !isReadableTurn(row)) return
  const content = firstRequest(messageTextContent(row).text)
  if (!content?.trim()) return
  return { ...row, message: { ...row.message, content } }
}

function isReadableTurn(row: JsonlMessageEntry) {
  return !row.queueTranscriptOnly && !row.isVisibleInTranscriptOnly && !row.error &&
    !row.isApiErrorMessage && row.message.model !== SYNTHETIC_MODEL && uuid.safeParse(row.uuid).success
}

// Walk the same assistant response spans as the rich transcript pager, newest
// first. The earliest block owns the ID and timestamp, even when it contains
// only thinking. A queued send can sit between two blocks of the same answer.
export async function* groupedChildRows(newestFirst: AsyncIterable<Entry> | Iterable<Entry>, first: string) {
  let head: JsonlMessageEntry | undefined
  const blocks = new Map<string, string>()
  function merged(firstBlock: JsonlMessageEntry) {
    const content = [...blocks.values()].reverse().join('')
    blocks.clear()
    return { ...firstBlock, message: { ...firstBlock.message, content } }
  }
  for await (const row of newestFirst) {
    if (row.type === 'system' || (!isChildOpening(row, first) && (row.isSidechain || row.isMeta || row.forkedFrom))) continue
    if (row.type === 'user' && row.isQueuedCommand && !isChildOpening(row, first)) {
      yield row
      continue
    }
    const id = row.type === 'assistant' && row.message?.id
    if (head && head.message.id !== id) {
      yield merged(head)
      head = undefined
    }
    if (!id) yield row
    else if (row.uuid !== first && isReadableTurn(row)) {
      head = row
      blocks.set(row.uuid, messageTextContent(row).text)
    }
  }
  if (head) yield merged(head)
}

export function sideChatTurn(entry: Entry, initialMessageUuid: string): SideChatTurn | undefined {
  const row = childMessage(entry, initialMessageUuid)
  if (!row || !isReadableTurn(row)) return
  const text = visibleText(row)
  if (!text?.trim()) return
  const mention = row.type === 'user' && parseThreadMention(messageTextContent(row).text)?.mention
  return {
    uuid: row.uuid,
    type: row.type,
    timestamp: row.timestamp,
    text,
    ...(mention && mention.messageUuid === row.uuid && { threadReplyId: mention.replyId }),
  }
}

// The SDK may combine queued deliveries into a single row. For recovery
// accept a block only when both the row and the host marker name this send.
function deliveryTurn(row: Entry, first: string, through?: string) {
  if (through && row.type === 'user' && row.mergedSendUuids?.length &&
    (row.uuid === through || row.mergedSendUuids.includes(through)) && Array.isArray(row.message.content)) {
    for (const block of row.message.content) {
      if (block.type !== 'text') continue
      const text = block.text.trimEnd()
      if (parseThreadMention(text)?.mention.messageUuid !== through) continue
      const send = restoreSideChatSend({ ...row, uuid: through, mergedSendUuids: undefined, message: { ...row.message, content: text } })
      return sideChatTurn(send, first)
    }
    return
  }
  return sideChatTurn(row, first)
}

function splitsPair(text: string, index: number) {
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff && index > 0
}

/** Only a reader bounded by the verified first request can stop at a full page. */
export async function readSideChatTurns(
  newestFirst: AsyncIterable<Entry> | Iterable<Entry>,
  initialMessageUuid: string,
  before?: string,
  through?: ThreadThrough,
  assistantOnly = false,
  verifiedOpening = false,
): Promise<SideChatTurn[]> {
  const turns: SideChatTurn[] = []
  const throughMessageUuid = typeof through === 'string' ? through : through?.uuid
  let withinReference = throughMessageUuid === undefined
  let withinPage = before === undefined
  let chars = 0
  let full = false
  for await (const row of groupedChildRows(newestFirst, initialMessageUuid)) {
    // Once full, only the opening proof can affect this page. Its validity
    // is independent of whether it has readable prose.
    const opening = isChildOpening(row, initialMessageUuid)
    if (full && !opening) continue
    const turn = assistantOnly && row.type !== 'assistant' ? undefined : deliveryTurn(row, initialMessageUuid, throughMessageUuid)
    if (turn) {
      if (turn.uuid === throughMessageUuid) withinReference = true
      if (turn.uuid === before) {
        if (!withinReference) return []
        withinPage = true
      } else if (withinReference && withinPage && !full) {
        const until = typeof through === 'object' && turn.uuid === through.uuid ? through.textEnd : undefined
        if (until !== undefined && (until <= 0 || until >= turn.text.length || splitsPair(turn.text, until))) return []
        if (until !== undefined || turn.text.length > THREAD_PAGE_CHARACTERS) {
          const end = until ?? turn.text.length
          let start = Math.max(0, end - THREAD_PAGE_CHARACTERS)
          if (splitsPair(turn.text, start)) start++
          turn.textStart = start
          turn.text = turn.text.slice(start, end)
        }
        turns.push(turn)
        chars += turn.text.length
        // Keep lookahead for the next mixed cursor without sending 50
        // oversized turns across the actor boundary.
        full = turns.length === SIDE_CHAT_PAGE_SIZE || chars > 2 * THREAD_PAGE_CHARACTERS
        if (verifiedOpening && full) return turns.reverse()
      }
    }
    if (opening) {
      return withinReference && withinPage && childMessage(row, initialMessageUuid) ? turns.reverse() : []
    }
  }
  return []
}

// The SDK assigns a fresh source_uuid when it picks up steering. Preserve
// the original host correlation ID so a queued send still joins its author
// row. The ID never selects a person directly. The lookup is session-scoped.
export function tagSideChatSend(id: string, text: string, track = true) {
  // Wrap a literal leading marker too. The reader consumes exactly one
  // server-issued id, even when someone pastes a whole previous prompt.
  if (!track && !text.startsWith('<!-- gamut-send ')) return text
  return '<!-- gamut-send ' + id + ' -->\n' + text
}

export function restoreSideChatSend(row: JsonlMessageEntry): JsonlMessageEntry {
  if (row.type !== 'user' || row.forkedFrom) return row
  const content = row.message?.content
  const text = typeof content === 'string' ? content : content?.[0]?.type === 'text' ? content[0].text : undefined
  const match = text?.match(/^<!-- gamut-send ([\da-f-]{36}) -->\n/)
  if (!match || !text || !uuid.safeParse(match[1]).success) return row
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
