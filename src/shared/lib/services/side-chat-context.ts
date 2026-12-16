import { messageTextContent } from '@shared/lib/utils/message-transform'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { appendCitations } from '@shared/lib/utils/citations'
import { z } from 'zod'
import type { JsonlMessageEntry, JsonlSystemEntry } from '@shared/lib/types/agent'
import { SYNTHETIC_MODEL } from '@shared/lib/utils/synthetic-message'
import { userRequestText } from '@shared/lib/utils/user-request-text'

const DIGEST_LIMIT = 8_000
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

function visibleText(row: JsonlMessageEntry) {
  if (row.type === 'user') return userRequestText(row)
  const { content } = row.message
  return typeof content === 'string'
    ? content
    : content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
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
    if (row.isSidechain || row.isQueuedCommand || row.queueTranscriptOnly || row.isVisibleInTranscriptOnly) continue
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
    if (row.type === 'assistant' && (row.uuid === anchorMessageUuid || (anchorGroup && id === anchorGroup))) {
      anchor = (anchor ? anchor + '\n' + text : text).slice(0, ANCHOR_LIMIT)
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

export interface SideChatTurn {
  uuid: string
  type: 'user' | 'assistant'
  timestamp: string
  text: string
  composerText?: string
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

export function sideChatTurn(row: Entry, initialMessageUuid: string): SideChatTurn | undefined {
  if (
    row.type === 'system' ||
    row.forkedFrom ||
    row.isSidechain ||
    row.isMeta ||
    row.queueTranscriptOnly ||
    row.isVisibleInTranscriptOnly ||
    row.error ||
    row.isApiErrorMessage ||
    row.message.model === SYNTHETIC_MODEL ||
    !uuid.safeParse(row.uuid).success
  )
    return
  let text: string | null
  let original = row.type === 'user' ? messageTextContent(row).text : undefined
  if (row.uuid === initialMessageUuid) {
    if (row.type !== 'user') return
    original = firstRequest(original ?? '')
    if (!original) return
    text = userRequestText({ ...row, message: { ...row.message, content: original } })
  } else {
    text = visibleText(row)
  }
  if (!text?.trim()) return
  // Keep the readable form for summaries and the agent reader. Only a validated
  // citation block is needed to reconstruct cards in the drawer.
  const parts = original && original.length <= DIGEST_LIMIT ? parseUserMessageParts(original) : undefined
  const composerText = parts?.citations ? appendCitations(parts.text, parts.citations) : undefined
  return {
    uuid: row.uuid,
    type: row.type,
    timestamp: row.timestamp,
    text: text.slice(0, DIGEST_LIMIT),
    ...(composerText && { composerText }),
  }
}

/** Scan newest first, stopping at the accepted question so a child page never
 * traverses its inherited prefix. Even a full page needs proof of that boundary. */
export async function readSideChatTurns(
  newestFirst: AsyncIterable<Entry> | Iterable<Entry>,
  initialMessageUuid: string,
  before?: string,
  throughMessageUuid?: string,
): Promise<SideChatTurn[]> {
  const turns: SideChatTurn[] = []
  let withinReference = throughMessageUuid === undefined
  let withinPage = before === undefined
  for await (const row of newestFirst) {
    const turn = sideChatTurn(row, initialMessageUuid)
    if (turn) {
      if (turn.uuid === throughMessageUuid) withinReference = true
      if (turn.uuid === before) {
        if (!withinReference) return []
        withinPage = true
      } else if (withinReference && withinPage && turns.length < SIDE_CHAT_PAGE_SIZE) {
        turns.push(turn)
      }
    }
    if (row.uuid === initialMessageUuid) return turn && withinReference && withinPage ? turns.reverse() : []
  }
  return []
}

type ChildEntry = JsonlMessageEntry & { isMeta?: boolean; isSidechain?: boolean }

/** Stop at the first accepted send, before any inherited row. Do not release
 * even the latest page until the marker and handoff have both been verified. */
export async function visibleChildTranscript(
  newestFirst: AsyncIterable<ChildEntry> | Iterable<ChildEntry>,
  first: string,
) {
  const rows: JsonlMessageEntry[] = []
  for await (const row of newestFirst) {
    if (row.uuid === first) {
      if (row.type !== 'user' || row.forkedFrom || row.isMeta || row.isSidechain) return []
      const content = firstRequest(messageTextContent(row).text)
      if (!content) return []
      rows.push({ ...row, message: { ...row.message, content } })
      return rows.reverse()
    }
    if (!row.isMeta && !row.forkedFrom && !row.isSidechain) rows.push(row)
  }
  return []
}

// The SDK assigns a fresh source_uuid when it picks up steering. Preserve
// the original host correlation ID so a queued send still joins its author
// row. The ID never selects a person directly. The lookup is session-scoped.
export function tagSideChatSend(id: string, text: string) {
  return '<!-- gamut-send ' + id + ' -->\n' + text
}

export function restoreSideChatSend(row: JsonlMessageEntry): JsonlMessageEntry {
  if (row.type !== 'user' || row.forkedFrom) return row
  const content = row.message.content
  const text = typeof content === 'string' ? content : content[0]?.type === 'text' ? content[0].text : undefined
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
