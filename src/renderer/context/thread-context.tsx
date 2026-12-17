import type { ThreadTarget } from '@shared/lib/notifications/notification-destination'
import { newDiscussionId } from '@renderer/hooks/thread-request'
import { useAgent } from '@renderer/hooks/use-agents'
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useSideChats } from '@renderer/hooks/use-side-chats'
import { ThreadContext } from './thread-selection'
import type { Citation } from '@shared/lib/utils/citations'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import type { ApiMessage } from '@shared/lib/types/api'
import { useHeaderTraySlot } from '@renderer/components/layout/content-shell'
import { useSessionTray, useRequiredTray, useTrayState } from './session-tray-context'
import { useUser } from './user-context'
import { useThreadSummaryQuery } from '@renderer/hooks/use-session-threads'
import type { ThreadAnchor } from '@shared/lib/session-threads/thread-schema'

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
  const summaries = useMemo(() => summaryQuery.data ?? new Map<string, ThreadAnchor>(), [summaryQuery.data])
  const { byAnchor, byChild } = useMemo(() => {
    const byChild = new Map<string, ThreadAnchor>()
    const byAnchor = new Map<string, string[]>()
    for (const row of summaries.values()) {
      if (row.childId) byChild.set(row.childId, row)
      const siblings = byAnchor.get(row.anchorMessageUuid)
      if (siblings) siblings.push(row.discussionId)
      else byAnchor.set(row.anchorMessageUuid, [row.discussionId])
    }
    return { byAnchor, byChild }
  }, [summaries])
  const tab = tabs.find((item) => item.kind === 'utility' && item.id === 'threads')
  const { isLoading: loadingThreads, isError: threadError, refetch: retryThreads } = summaryQuery
  const isOpen = !!tab && selected === tab.key && !hidden
  return useMemo(() => {
    const view = (tab?.kind === 'utility' ? (tab.target as ThreadView | null) : null) ?? { kind: 'index' as const }
    const open = (target: ThreadView) => tray.openUtility('threads', target)
    const close = () => {
      if (tab) tray.close(tab.key)
    }
    return {
      agentName: agent?.name,
      byAnchor,
      byChild,
      loadingThreads,
      threadError,
      retryThreads,
      count: summaries.size,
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
    byAnchor,
    byChild,
    loadingThreads,
    threadError,
    retryThreads,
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
  const { childSessionId, discussionId, threadReplyId } = useSearch({ strict: false })
  const quote = useLocation({ select: (location) => location.state.citation })
  const id = childSessionId ?? discussionId
  const token = id && props.sessionId
    ? JSON.stringify([model.me.id, props.agentSlug, props.sessionId, childSessionId, discussionId, threadReplyId])
    : undefined
  const target = id && (childSessionId ? model.byChild.get(id) : model.summaries.get(id))
  const { retryThreads } = model
  const [missing, setMissing] = useState<string>()
  const consumed = useRef<string>()

  // A notification can beat the summary event. Join a running refresh or
  // fetch once on a cache miss, even during the query's freshness window.
  useEffect(() => {
    if (!token || !id || target) return
    let active = true
    const check = async () => {
      if (!active) return
      const result = await retryThreads({ cancelRefetch: false })
      if (!active) return
      if (!result.isSuccess) {
        toast('Could not load thread', { action: { label: 'Retry', onClick: check } })
        return
      }
      const found = childSessionId
        ? [...result.data.values()].some(row => row.childId === childSessionId)
        : result.data.has(id)
      if (!found) setMissing(token)
    }
    void check()
    return () => { active = false }
  }, [token, target, retryThreads, childSessionId, id])

  useEffect(() => {
    if (!token) {
      consumed.current = undefined
      setMissing(undefined)
      return
    }
    if (consumed.current === token || (!target && missing !== token)) return
    consumed.current = token
    if (target)
      model.open({
        kind: 'chat',
        id: target.discussionId,
        parent: model.side.parentFor(target.anchorMessageUuid),
        excerpt: childSessionId && quote?.threadId === childSessionId ? quote : undefined,
        reply: threadReplyId ? { kind: childSessionId ? 'agent' : 'teammate', id: threadReplyId } : undefined,
      })
    else toast('Thread unavailable')
    void navigate({
      to: '.',
      replace: true,
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        childSessionId: undefined,
        discussionId: undefined,
        threadReplyId: undefined,
      }),
      state: (prev) => ({ ...prev, citation: undefined }),
    })
  }, [token, target, missing, childSessionId, threadReplyId, model, quote, navigate])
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
