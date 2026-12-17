import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { z } from 'zod'
import { belongsToThread, type ThreadReply } from '@shared/lib/session-threads/thread-schema'
import { mergeThreadHistory } from '@shared/lib/session-threads/thread-history'
import {
  getThread,
  getThreadReply,
  getThreadSource,
  threadReplyPage,
  type ThreadKey,
} from '@shared/lib/session-threads/thread-service'
import { userRequestText } from '@shared/lib/utils/user-request-text'
import { parseMentions } from '@shared/lib/utils/mentions'
import { messageTextContent } from '@shared/lib/utils/message-transform'
import { parseUserSends } from '@shared/lib/utils/user-message-parts'
import type { AgentOperations } from '@shared/lib/agent-actor'
import {
  referenceRequest,
  referenceSuffix,
  threadMentionSuffix,
  type ThreadMention,
} from '@shared/lib/utils/side-chat-reference'
import type { JsonlMessageEntry, SessionMetadata } from '@shared/lib/types/agent'
import { SIDE_CHAT_PAGE_SIZE, THREAD_PAGE_CHARACTERS } from './side-chat-context'

/** Only a posted mention can bring earlier human replies into an agent turn. */
export async function mentionContext(
  actor: AgentOperations,
  parent: string,
  discussionId: string,
  replyId: string,
  messageUuid: string,
) {
  const key = { agentSlug: actor.slug, sessionId: parent, discussionId }
  const page = await threadReplyPage(key, undefined, 4, { through: replyId })
  const request = page.replies.at(-1)
  if (
    !request?.invokeAgent ||
    request.id !== replyId ||
    request.invocationStatus === 'cancelled' ||
    request.invocationStatus === 'failed'
  )
    throw new Error('Thread mention unavailable')
  const excerpt = page.replies
    .slice(0, -1)
    .map((reply) => (reply.sender?.name ?? 'Teammate') + ': ' + quotedText(reply).slice(0, 600))
    .join('\n')
    .slice(-2000)
  return threadMentionSuffix({ discussionId, replyId, messageUuid, excerpt })
}

async function readMention(
  actor: AgentOperations,
  child: string,
  meta: SessionMetadata,
  mention: ThreadMention,
  before?: string,
) {
  const side = meta.sideChat
  if (!side || !(await actor.sessions.isKnown(side.parentSessionId, { excludeSideChats: true })))
    return null
  const key = { agentSlug: actor.slug, sessionId: side.parentSessionId, discussionId: mention.discussionId }
  const [thread, request] = await Promise.all([getThread(key), getThreadReply(key, mention.replyId)])
  if (!request?.invokeAgent || request.invocationStatus === 'failed' || request.invocationStatus === 'cancelled')
    return null
  const purpose = request.deliveryUuid ? 'accepted' : 'opening'
  if (!thread || !belongsToThread(side, key, thread.anchorMessageUuid, purpose)) return null
  if (request.deliveryUuid) {
    if (thread.childId !== child || request.deliveryUuid !== mention.messageUuid) return null
  } else {
    // The first tool call can beat the host's acknowledgment. Only its
    // registered receipt may authorize a read before the binding exists.
    const receipt = meta.creationSetup
    if (
      receipt?.initialMessageUuid !== mention.messageUuid ||
      receipt.requestId !== mention.replyId ||
      receipt.userId !== request.userId
    )
      return null
    if (thread.childId !== child && (thread.childId || (request.invocationStatus !== 'pending' && request.invocationStatus !== 'uncertain'))) return null
  }
  const page = await humanPage(key, mention.replyId, before)
  if (!page) return null
  return {
    kind: 'mention',
    parentSessionId: key.sessionId,
    anchorMessageUuid: thread.anchorMessageUuid,
    throughMessageUuid: mention.replyId,
    ...page,
  }
}

function sourceTitle(entry: JsonlMessageEntry) {
  const text = entry.type === 'assistant' ? messageTextContent(entry).text : userRequestText(entry)
  return threadTitle(text ?? '')
}

// Live links name a discussion, never a freely chosen child session.
async function resolveDiscussion(actor: AgentOperations, parent: string, discussionId: string) {
  const key = { agentSlug: actor.slug, sessionId: parent, discussionId }
  const thread = await getThread(key)
  if (!thread) return null
  const { childId, anchorMessageUuid: anchor } = thread
  const meta = childId ? await actor.sessions.metadata(childId) : null
  const side = meta?.sideChat
  if (childId && !belongsToThread(side, key, anchor)) return null
  return { key, anchor, child: childId, meta }
}

/** Only the parent send route can resolve a draft. The client supplies no quoted text or provenance. */
export async function prepareReference(actor: AgentOperations, parent: string, messageUuid: string, input: unknown) {
  const parsed = referenceRequest.safeParse(input)
  if (!parsed.success) return null

  if (!(await actor.sessions.isKnown(parent, { excludeSideChats: true }))) return null
  const discussion = await resolveDiscussion(actor, parent, parsed.data.discussionId)
  if (!discussion) return null
  const source = await getThreadSource(actor, parent, discussion.anchor, { preview: !discussion.meta?.name?.trim() })
  if (!source) return null
  return referenceSuffix({
    ...parsed.data,
    messageUuid,
    parentSessionId: parent,
    anchorMessageUuid: discussion.anchor,
    title: discussion.meta?.name?.trim().slice(0, 200) || sourceTitle(source.entry),
  })
}

/** Verify the exact posted message on every page, including continuation reads. */
export async function readSharedSideChat(actor: AgentOperations, parent: string, messageUuid: string, before?: string) {
  if (!(await actor.sessions.isKnown(parent, { excludeSideChats: false }))) return null
  const meta = await actor.sessions.metadata(parent)
  const row = await actor.messages.findLastEntry(parent, { kind: 'user', uuid: messageUuid, includeMerged: true })
  if (
    row?.type !== 'user' ||
    row.forkedFrom ||
    ('isMeta' in row && row.isMeta) ||
    (row.uuid !== messageUuid && !row.mergedSendUuids?.includes(messageUuid))
  )
    return null
  const sends = parseUserSends(messageTextContent(row))
  if (meta?.sideChat) {
    const mention = sends.find((send) => send.threadMention?.messageUuid === messageUuid)?.threadMention
    return mention ? readMention(actor, parent, meta, mention, before) : null
  }
  const card = sends.find((send) => send.sideChatReference?.messageUuid === messageUuid)?.sideChatReference
  // The host assigns a fresh UUID after receiving the request. Copying a serialized card
  // into another message (or another conversation) never grants access to that chat.
  if (!card || card.parentSessionId !== parent) return null

  const discussion = await resolveDiscussion(actor, parent, card.discussionId)
  if (!discussion || discussion.anchor !== card.anchorMessageUuid) return null
  const page = await mixedPage(actor, discussion.key, discussion.child, before)
  return page && { kind: 'thread', parentSessionId: parent, anchorMessageUuid: discussion.anchor, ...page }
}

function boundedPage<T extends { uuid: string; text: string; textStart?: number }>(turns: T[], limit = SIDE_CHAT_PAGE_SIZE) {
  // Bound tool output independently from the UI page size.
  let remaining = THREAD_PAGE_CHARACTERS
  let start = turns.length
  while (start > Math.max(0, turns.length - limit) && remaining >= turns[start - 1].text.length) {
    remaining -= turns[--start].text.length
    if (turns[start].textStart) break
  }
  const page = turns.slice(start)
  return { turns: page, before: start ? page[0]?.uuid : undefined }
}

function quotedText(reply: ThreadReply) {
  const text = parseMentions(reply.text).cleanText
  if (reply.invocationStatus === 'uncertain') return '[Agent delivery unconfirmed] ' + text
  return reply.invocationStatus === 'cancelled' ? '[Agent request canceled] ' + text : text
}

function humanTurn(reply: ThreadReply) {
  return {
    uuid: reply.id,
    timestamp: reply.createdAt,
    type: 'user' as const,
    sender: reply.sender?.name ?? 'Teammate',
    text: quotedText(reply),
  }
}

async function humanPage(key: ThreadKey, cutoff: string, before?: string) {
  if (before && !z.uuid().safeParse(before).success) return null
  const { replies } = await threadReplyPage(key, before, SIDE_CHAT_PAGE_SIZE + 1, { through: cutoff })
  return replies.length ? boundedPage(replies.map(humanTurn)) : null
}

// Store the newest *unconsumed* ID for both sources, including a source
// that contributed nothing. A fresh read follows the live link, but an
// older-page request cannot accidentally pick up newly appended messages.
const cursorPart = z.union([z.uuid(), z.literal('end')])
// Oversized answers page backwards within one UUID. Only the child stream
// needs a text cursor since SQL replies are shorter than the page budget.
const textEnd = z.string().regex(/^[1-9]\d{0,8}$/).transform(Number)
const mixedCursor = z.tuple([cursorPart, cursorPart, textEnd.optional()])
  .refine(([, child, end]) => end === undefined || child !== 'end')
export const referenceCursor = z
  .string()
  .max(83)
  .refine((value) => z.uuid().safeParse(value).success || mixedCursor.safeParse(value.split(':')).success)

async function mixedPage(actor: AgentOperations, key: ThreadKey, childId: string | null, before?: string) {
  const parsed = mixedCursor.optional().safeParse(before?.split(':'))
  if (!parsed.success) return null
  const [dbThrough, childThrough, end] = parsed.data ?? []
  if (childThrough && childThrough !== 'end' && !childId) return null
  const through = end && childThrough ? { uuid: childThrough, textEnd: end } : childThrough
  const [page, answers] = await Promise.all([
    dbThrough === 'end' ? null : threadReplyPage(key, undefined, SIDE_CHAT_PAGE_SIZE, { through: dbThrough }),
    !childId || childThrough === 'end'
      ? []
      : actor.messages.sideChatTurns(childId, key.sessionId, through, true),
  ])
  const people = page?.replies.map(humanTurn) ?? []
  if (dbThrough && dbThrough !== 'end' && people.at(-1)?.uuid !== dbThrough) return null
  if (childThrough && childThrough !== 'end' && answers.at(-1)?.uuid !== childThrough) return null
  const mixed = mergeThreadHistory(
    people,
    answers,
    (t) => t.timestamp,
    (t) => t.timestamp,
  )
  if (!mixed.length) return null
  // Reserve one lookahead row when a source filled its page. This leaves
  // an inclusive cursor without another DB or actor round trip.
  const max =
    people.length === SIDE_CHAT_PAGE_SIZE || answers.length === SIDE_CHAT_PAGE_SIZE
      ? SIDE_CHAT_PAGE_SIZE - 1
      : SIDE_CHAT_PAGE_SIZE
  const { turns } = boundedPage(mixed, max)
  let peopleLeft = people.length
  let answersLeft = answers.length
  for (const turn of turns) {
    if (turn.type === 'assistant') answersLeft--
    else peopleLeft--
  }
  const oldest = turns[0]
  const fragment = oldest.type === 'assistant' && oldest.textStart ? oldest : undefined
  const nextAnswer = fragment ?? answers[answersLeft - 1]
  const cursor = [people[peopleLeft - 1]?.uuid ?? 'end', nextAnswer?.uuid ?? 'end']
  // A newer human reply may have filled the page before any agent text fit.
  const offset = fragment?.textStart ?? (nextAnswer?.uuid === childThrough ? end : undefined)
  if (offset) cursor.push(String(offset))
  return { turns, before: peopleLeft || nextAnswer ? cursor.join(':') : undefined }
}
