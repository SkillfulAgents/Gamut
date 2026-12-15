import { agents } from '@shared/lib/agent-actor'
import { isAuthMode } from '@shared/lib/auth/mode'
import { getSessionRosters } from '@shared/lib/services/session-participants-service'
import { transformMessages, type TransformedMessage } from '@shared/lib/utils/message-transform'
import { plainUserTags } from '@shared/lib/utils/mentions'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import type { SideChatSummary } from './side-chat-schema'

const PREVIEW_MAX = 160

/**
 * The side chats forked from answers in `sessionId`, oldest first. Each is a
 * session of its own whose index entry names the answer it hangs off
 * (`sideChatOf`); what it holds past the copied history is what it says.
 */
export async function listSideChats(agentSlug: string, sessionId: string): Promise<SideChatSummary[]> {
  const actor = await agents.require(agentSlug)
  const metadata = await actor.sessions.readMetadata()
  const ids = Object.entries(metadata)
    .filter(([, meta]) => meta.sideChatOf?.sessionId === sessionId)
    .map(([id]) => id)
  if (ids.length === 0) return []

  const rosters = isAuthMode() ? await getSessionRosters(agentSlug, ids).catch(() => null) : null
  const chats = await Promise.all(ids.map(async (id) => {
    const meta = metadata[id]
    const info = await actor.sessions.get(id, { metadata: meta })
    if (!info || !meta.sideChatOf) return null
    const said = await ownMessages(actor, id)
    const last = said.at(-1)
    return {
      id,
      name: info.name,
      anchorMessageId: meta.sideChatOf.messageId,
      createdAt: new Date(info.createdAt).toISOString(),
      lastActivityAt: new Date(info.lastActivityAt).toISOString(),
      replyCount: said.length,
      preview: last ? preview(last) : null,
      participants: (rosters?.get(id)?.people ?? []).map((person) => ({
        id: person.id, name: person.name, email: person.email, image: person.image ?? null, avatarColor: person.avatarColor ?? null,
      })),
    } satisfies SideChatSummary as SideChatSummary
  }))
  return chats
    .filter((chat) => chat !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** What was said in the side chat itself: its messages with text, not the history it was forked with. */
async function ownMessages(actor: Awaited<ReturnType<typeof agents.require>>, sessionId: string): Promise<TransformedMessage[]> {
  // A side chat nobody has written in yet has no transcript beyond the copy, or none at all.
  const entries = await actor.messages.withCompact(sessionId).catch(() => [])
  const own = entries.filter((entry) => !('forkedFrom' in entry && entry.forkedFrom) && !('isMeta' in entry && entry.isMeta))
  return transformMessages(own).filter((item): item is TransformedMessage =>
    (item.type === 'user' || item.type === 'assistant') && 'content' in item && typeof item.content === 'object' && !!item.content.text.trim())
}

function preview(message: TransformedMessage): string {
  const raw = message.type === 'user' ? parseUserMessageParts(message.content.text).text : message.content.text
  const text = plainUserTags(raw).replace(/\s+/g, ' ').trim()
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX).trimEnd()}…` : text
}
