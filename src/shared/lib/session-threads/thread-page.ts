import type { AgentOperations } from '@shared/lib/agent-actor'
import { readCount } from '@shared/lib/services/side-chat-activity'
import { withSessionStatus } from '@shared/lib/session-status'
import { belongsToThread } from './thread-schema'
import { agentComesLast } from './thread-history'
import { listThreadSummaries } from './thread-service'

type Filter = { anchorMessageUuid?: string; search?: string; cursor?: string }

// Page the discussions people can open. A child session contributes activity to
// its own discussion, never an additional row or a second roster.
export async function threadPage(actor: AgentOperations, sessionId: string, viewer: string, filter: Filter) {
  const threads = (await listThreadSummaries(actor.slug, sessionId, viewer))
    .filter(row => !filter.anchorMessageUuid || row.anchorMessageUuid === filter.anchorMessageUuid)
  const children = threads.some(t => t.childId) ? await actor.sessions.readMetadata(sessionId) : {}
  const needle = filter.search?.trim().toLowerCase()
  const candidates = threads.map(thread => {
    const { discussionId, anchorMessageUuid, childId } = thread
    const meta = childId ? children[childId] : undefined
    const side = meta?.sideChat
    const child = !side?.pending && belongsToThread(side, { sessionId, discussionId }, anchorMessageUuid) ? meta : undefined
    const activity = child?.sideChatActivity
    const latest = activity?.replyCount && agentComesLast(activity.lastActivity, thread.lastReplyAt) ? activity : undefined
    const count = activity?.replyCount ?? 0
    return {
      id: discussionId,
      childId: child ? childId : undefined,
      anchorMessageUuid,
      name: child?.name,
      participants: thread.repliers,
      replyCount: thread.replyCount + count,
      unreadCount: thread.unreadCount + (child ? Math.max(0, count - readCount(child, viewer)) : 0),
      lastActivity: latest?.lastActivity ?? thread.lastReplyAt,
      preview: latest?.preview ?? thread.lastReplyText,
      matches: !needle || [child?.name, activity?.preview, thread.lastReplyText].some(s => s?.toLowerCase().includes(needle)),
    }
  })
  const anchors = new Set(candidates.filter(row => !row.matches).map(row => row.anchorMessageUuid))
  const sources = new Set(needle && anchors.size ? await actor.messages.matchThreadSources(sessionId, [...anchors], needle) : [])
  const matches = candidates.filter(row => row.matches || sources.has(row.anchorMessageUuid))
    .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity) || a.id.localeCompare(b.id))
  const start = filter.cursor ? matches.findIndex(row => row.id === filter.cursor) + 1 : 0
  if (filter.cursor && !start) return { chats: [], nextCursor: null }
  const page = matches.slice(start, start + 50)
  const ids = page.flatMap(row => row.childId ? [{ id: row.childId }] : [])
  const statuses = ids.length ? withSessionStatus(ids, await actor.live()) : []
  const live = new Map(statuses.map(status => [status.id, status]))
  const chats = page.map(({ childId, matches: _matches, ...row }) => {
    const status = childId ? live.get(childId) : undefined
    return { ...row, isActive: !!status?.isActive, isAwaitingInput: !!status?.isAwaitingInput }
  })
  return { chats, nextCursor: start + chats.length < matches.length ? chats.at(-1)!.id : null }
}
