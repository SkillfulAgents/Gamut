import type { ThreadTarget } from '@shared/lib/notifications/notification-destination'
import { newDiscussionId } from '@renderer/hooks/thread-request'
import { useAgent } from '@renderer/hooks/use-agents'
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { toast } from 'sonner'
import { sourceText, useSideChats, type Discussion } from '@renderer/hooks/use-side-chats'
import { ThreadContext } from './thread-selection'
import type { Citation } from '@shared/lib/utils/citations'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import type { ApiMessage } from '@shared/lib/types/api'
import { useHeaderTraySlot } from '@renderer/components/layout/content-shell'
import { useSessionTray, useRequiredTray, useTrayState } from './session-tray-context'
import { useUser } from './user-context'
import { useThreadSummaryQuery } from '@renderer/hooks/use-session-threads'
import type { ThreadSummary } from '@shared/lib/session-threads/thread-schema'

export { useOptionalThread } from './thread-selection'

export type ThreadView =
  | { kind: 'index' }
  | { kind: 'chooser'; parent: ApiMessage }
  | {
      kind: 'chat'
      parent: ApiMessage
      id: string
      excerpt?: Citation
      reply?: { kind: ThreadTarget['kind']; id: string }
    }

type Scope = { sessionId: string; agentSlug: string; canReply: boolean; children: ReactNode }
function useThreadModel({ sessionId, agentSlug, canReply }: Scope) {
  const { data: agent } = useAgent(agentSlug)
  const tray = useRequiredTray()
  const { tabs, selected, hidden } = useTrayState(tray)
  const { user } = useUser()
  const me = useMemo(
    () => ({ id: user?.id ?? 'local', name: user?.name ?? 'You', image: user?.image }),
    [user?.id, user?.name, user?.image],
  )
  const side = useSideChats(agentSlug, sessionId, me.id)
  const summaryQuery = useThreadSummaryQuery(agentSlug, sessionId)
  const summaries = useMemo(() => summaryQuery.data ?? new Map<string, ThreadSummary>(), [summaryQuery.data])
  const { discussions, byAnchor, byChild, childFor, count } = useMemo(() => {
    const discussions = new Map<string, Discussion>()
    const byChild = new Map<string, string>()
    const childFor = new Map<string, string>()
    const byAnchor = new Map<string, string[]>()
    const seen = new Set<string>()
    function add(id: string, anchor: string, child?: string) {
      if (child) {
        byChild.set(child, id)
        childFor.set(id, child)
      }
      if (seen.has(id)) return
      seen.add(id)
      const siblings = byAnchor.get(anchor)
      if (siblings) siblings.push(id)
      else byAnchor.set(anchor, [id])
    }
    for (const [id, row] of summaries) {
      const anchor = row.anchorMessageUuid
      const parent = side.parentFor(anchor)
      add(id, anchor, row.childId)
      discussions.set(id, {
        id,
        parent,
        model: row.model,
        title: sourceText(parent).slice(0, 120) || 'Thread',
        summary: {
          replyCount: row.replyCount,
          lastMessageUuid: row.lastReplyId,
          lastActivity: row.lastReplyAt,
          preview: row.lastReplyText,
          isActive: false,
          isAwaitingInput: false,
          unreadCount: row.unreadCount,
          participants: row.repliers,
        },
      })
    }
    // Mixed discussions appear in both APIs. Keep the durable discussion
    // ID for drafts, deep links and counts and the child ID for its stream.
    for (const [child, row] of side.byId) {
      add(byChild.get(child) ?? row.discussionId ?? child, row.anchorMessageUuid, child)
    }
    return { discussions, byAnchor, byChild, childFor, count: seen.size }
  }, [summaries, side])
  const tab = tabs.find((item) => item.kind === 'utility' && item.id === 'threads')
  const { isLoading: loadingHuman, isError: humanError, refetch: retryHuman } = summaryQuery
  const isOpen = !!tab && selected === tab.key && !hidden
  return useMemo(() => {
    const view = (tab?.kind === 'utility' ? (tab.target as ThreadView | null) : null) ?? { kind: 'index' as const }
    const open = (target: ThreadView) => tray.openUtility('threads', target)
    const close = () => {
      if (tab) tray.close(tab.key)
    }
    return {
      agentName: agent?.name,
      discussions,
      byAnchor,
      byChild,
      childFor,
      loadingHuman,
      humanError,
      retryHuman,
      count,
      side,
      summaries,
      isOpen,
      view,
      open,
      close,
      canReply,
      me,
      sessionId,
      agentSlug,
      parent: 'parent' in view ? view.parent : null,
      selectedThread: tab,
      start: (parent: ApiMessage) =>
        open({
          kind: 'chat',
          parent,
          id: newDiscussionId(me.id, sessionId, agentSlug, parent.id, byAnchor.get(parent.id)),
        }),
    }
  }, [
    tab,
    tray,
    agent?.name,
    discussions,
    byAnchor,
    byChild,
    childFor,
    count,
    loadingHuman,
    humanError,
    retryHuman,
    side,
    summaries,
    isOpen,
    canReply,
    me,
    sessionId,
    agentSlug,
  ])
}

export type ThreadModel = ReturnType<typeof useThreadModel>

function ThreadScope(props: Scope) {
  const model = useThreadModel(props)
  const slot = useHeaderTraySlot()
  const navigate = useNavigate()
  const { sideChatId, threadMessageId, threadReplyId } = useSearch({ strict: false })
  const quote = useLocation({ select: (location) => location.state.citation })
  const consumed = useRef<string | undefined>(undefined)
  useEffect(() => {
    const id = sideChatId ?? threadMessageId
    if (!id || !props.sessionId) {
      consumed.current = undefined
      return
    }
    const token = JSON.stringify([props.sessionId, sideChatId, threadMessageId, threadReplyId])
    if (consumed.current === token || model.side.loading || model.loadingHuman) return
    consumed.current = token
    const child = sideChatId && model.side.byId.get(sideChatId)
    const discussion = model.discussions.get(id)
    if (child)
      model.open({
        kind: 'chat',
        id: model.byChild.get(child.id) ?? child.id,
        parent: model.side.parentFor(child.anchorMessageUuid),
        excerpt: quote?.threadId === id ? quote : undefined,
        reply: threadReplyId ? { kind: 'agent', id: threadReplyId } : undefined,
      })
    else if (discussion)
      model.open({
        kind: 'chat',
        id,
        parent: discussion.parent,
        reply: threadReplyId ? { kind: 'teammate', id: threadReplyId } : undefined,
      })
    else toast('Thread unavailable')
    void navigate({
      to: '.',
      replace: true,
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        sideChatId: undefined,
        threadMessageId: undefined,
        threadReplyId: undefined,
      }),
      state: (prev) => ({ ...prev, citation: undefined }),
    })
  }, [props.sessionId, sideChatId, threadMessageId, threadReplyId, model, quote, navigate])
  return (
    <ThreadContext.Provider value={props.sessionId ? model : null}>
      {props.sessionId &&
        slot &&
        createPortal(
          <button
            type="button"
            onClick={() => model.open({ kind: 'index' })}
            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs hover:bg-muted"
            aria-label="Threads"
          >
            <MessagesCircleIcon className="size-4" />
            <span className="hidden sm:inline">Threads</span>
            {!!model.count && (
              <span className="hidden rounded bg-muted px-1 text-muted-foreground sm:inline">{model.count}</span>
            )}
          </button>,
          slot,
        )}
      {props.children}
    </ThreadContext.Provider>
  )
}

export function ThreadProvider(props: Omit<Scope, 'sessionId'> & { sessionId: string | null }) {
  const tray = useSessionTray()
  // Adopting the first session must preserve the mounted editor and footer.
  return tray ? <ThreadScope {...props} sessionId={props.sessionId ?? ''} /> : props.children
}
