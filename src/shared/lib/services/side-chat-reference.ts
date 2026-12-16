import { z } from 'zod'
import { isAuthMode } from '@shared/lib/auth/mode'
import { transcriptSenders } from './message-author-annotation-service'
import { getMessageAuthorUserId, sharedReplyPage } from '@shared/lib/session-threads/thread-service'
import { userRequestText } from '@shared/lib/utils/user-request-text'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { isSessionIdWellFormed } from '@shared/lib/agent-actor/session-store'
import { parseReference, referenceRequest, referenceSuffix } from '@shared/lib/utils/side-chat-reference'
import { SIDE_CHAT_PAGE_SIZE } from './side-chat-context'

/** Only the parent send route can resolve a draft. The client supplies no quoted text or provenance. */
export async function prepareReference(actor: AgentOperations, parent: string, messageUuid: string, input: unknown) {
  const parsed = referenceRequest.safeParse(input)
  if (!parsed.success || !isSessionIdWellFormed(parsed.data.childId)) return null
  const { childId, throughMessageUuid } = parsed.data
  const sharedAt = new Date().toISOString()
  if (parsed.data.kind === 'teammate') {
    if (!parsed.data.attachedAt || !z.string().uuid().safeParse(childId).success) return null
    if (!(await actor.sessions.isKnown(parent, { excludeSideChats: true }))) return null
    if (!(await getMessageAuthorUserId(actor.slug, parent, childId))) return null
    const original = await actor.messages.findLastEntry(parent, { kind: 'user', uuid: childId })
    if (
      original?.type !== 'user' ||
      original.uuid !== childId ||
      original.forkedFrom ||
      ('isMeta' in original && original.isMeta)
    )
      return null
    const key = { agentSlug: actor.slug, sessionId: parent, parentMessageUuid: childId }
    const page = await sharedReplyPage(key, throughMessageUuid, undefined, 1)
    const last = page?.replies[0]
    if (!last || last.id !== throughMessageUuid) return null
    return referenceSuffix({
      ...parsed.data,
      messageUuid,
      parentSessionId: parent,
      anchorMessageUuid: childId,
      title: (userRequestText(original) || 'Teammate thread').slice(0, 200),
      excerpt: ((last.sender?.name || 'Former member') + ': ' + last.text).slice(0, 2000),
      sharedAt,
      throughAt: last.createdAt,
    })
  }
  const child = await actor.sessions.metadata(childId)
  if (!child?.sideChat || child.sideChat.pending || child.sideChat.parentSessionId !== parent) return null
  const turns = await actor.messages.sideChatTurns(childId, parent, undefined, throughMessageUuid)
  const last = turns.at(-1)
  if (!last || last.uuid !== throughMessageUuid) return null
  return referenceSuffix({
    ...parsed.data,
    messageUuid,
    parentSessionId: parent,
    anchorMessageUuid: child.sideChat.anchorMessageUuid,
    sharedAt,
    throughAt: last.timestamp,
    title: (child.name || 'Thread').slice(0, 200),
    excerpt: last.text.slice(0, 2000),
  })
}

/** Resolve the exact posted user message on every page. A caller cannot move the cutoff or pick a child. */
export async function readSharedSideChat(actor: AgentOperations, parent: string, messageUuid: string, before?: string) {
  if (!(await actor.sessions.isKnown(parent, { excludeSideChats: true }))) return null
  const row = await actor.messages.findLastEntry(parent, { kind: 'user', uuid: messageUuid })
  if (row?.type !== 'user' || row.uuid !== messageUuid || row.forkedFrom || ('isMeta' in row && row.isMeta)) return null
  const content = row.message.content
  const text =
    typeof content === 'string'
      ? content
      : content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
  const card = parseReference(text)?.card
  // The host assigns a fresh UUID after receiving the request. Copying a serialized card
  // into another message (or another conversation) never grants access to that chat.
  if (
    !card ||
    card.messageUuid !== messageUuid ||
    card.parentSessionId !== parent ||
    !isSessionIdWellFormed(card.childId)
  )
    return null
  const metadata = {
    kind: card.kind ?? 'agent',
    parentSessionId: parent,
    anchorMessageUuid: card.anchorMessageUuid,
    throughMessageUuid: card.throughMessageUuid,
    throughAt: card.throughAt,
    attachedAt: card.attachedAt,
    sharedAt: card.sharedAt,
  }
  if (card.kind === 'teammate') {
    if (card.childId !== card.anchorMessageUuid) return null
    const key = { agentSlug: actor.slug, sessionId: parent, parentMessageUuid: card.anchorMessageUuid }
    const result = await sharedReplyPage(key, card.throughMessageUuid, before, SIDE_CHAT_PAGE_SIZE + 1)
    if (!result) return null
    const turns = result.replies.map((reply) => ({
      uuid: reply.id,
      timestamp: reply.createdAt,
      type: 'user',
      sender: reply.sender?.name ?? 'Former member',
      text: reply.text,
    }))
    return {
      ...metadata,
      hasNewerReplies: result.hasNewerReplies,
      ...boundedPage(turns, turns.length > SIDE_CHAT_PAGE_SIZE),
    }
  }
  const turns = await actor.messages.sideChatTurns(card.childId, parent, before, card.throughMessageUuid)
  if (!turns.length) return null
  // Resolve only the people on this page, using the drawer's authoritative
  // attribution. The model gets display names, never account or profile IDs.
  const page = boundedPage(turns)
  const userIds = page.turns.filter(turn => turn.type === 'user').map(turn => turn.uuid)
  const [child, senders] = await Promise.all([
    actor.sessions.metadata(card.childId),
    isAuthMode() && userIds.length ? transcriptSenders(actor.slug, card.childId, userIds) : undefined,
  ])
  const latest = child?.sideChatActivity?.lastMessageUuid
  return {
    ...metadata,
    hasNewerReplies: latest ? latest !== card.throughMessageUuid : undefined,
    before: page.before,
    turns: page.turns.map(({ uuid, type, timestamp, text }) => {
      const author = senders?.get(uuid)
      return { uuid, type, timestamp, text, sender: author?.kind === 'person' ? author.name : undefined }
    }),
  }
}

function boundedPage<T extends { uuid: string; text: string }>(
  turns: T[],
  hasOlder = turns.length === SIDE_CHAT_PAGE_SIZE,
) {
  // Bound tool output independently from the UI page size.
  let remaining = 24000
  let start = turns.length
  while (start > Math.max(0, turns.length - SIDE_CHAT_PAGE_SIZE) && remaining >= turns[start - 1].text.length)
    remaining -= turns[--start].text.length
  const page = turns.slice(start)
  return { turns: page, before: start || hasOlder ? page[0]?.uuid : undefined }
}
