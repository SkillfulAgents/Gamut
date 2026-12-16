import { useAgent } from '@renderer/hooks/use-agents'
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useSideChats } from '@renderer/hooks/use-side-chats'
import { ThreadContext } from './thread-selection'
import type { Citation } from '@shared/lib/utils/citations'
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import type { ApiMessage } from '@shared/lib/types/api'
import { useHeaderTraySlot } from '@renderer/components/layout/content-shell'
import { useSessionTray, useRequiredTray, useTrayState } from './session-tray-context'
import { useUser } from './user-context'
import { useThreadSummaries } from '@renderer/hooks/use-session-threads'
import { parseUserSends, readableUserSends } from '@shared/lib/utils/user-message-parts'
import type { Discussion } from '@renderer/hooks/use-side-chats'

export { useOptionalThread } from './thread-selection'

export type ThreadView =
  | { kind: 'index' }
  | { kind: 'chooser' | 'human' | 'new'; parent: ApiMessage }
  | { kind: 'chat'; parent: ApiMessage; id: string; excerpt?: Citation }

type Scope = { sessionId: string; agentSlug: string; canReply: boolean; children: ReactNode }
function useThreadModel({ sessionId, agentSlug, canReply }: Scope) {
  const { data: agent } = useAgent(agentSlug)
  const tray = useRequiredTray()
  const { tabs, selected, hidden } = useTrayState(tray)
  const { user } = useUser()
  const me = { id: user?.id ?? 'local', name: user?.name ?? 'You', image: user?.image }
  const side = useSideChats(agentSlug, sessionId, me.id, agent?.name)
  const summaries = useThreadSummaries(agentSlug, sessionId)
  const human: Discussion[] = []
  for (const [id, row] of summaries) {
    const source = side.sources.get(id)
    const parent: ApiMessage =
      source?.type === 'user'
        ? source
        : {
            id,
            type: 'user',
            createdAt: new Date(row.lastReplyAt),
            content: { text: 'Earlier message' },
            toolCalls: [],
          }
    human.push({
      id,
      parent,
      title: readableUserSends(parseUserSends(parent.content)) || 'Thread',
      summary: {
        replyCount: row.replyCount,
        lastMessageUuid: row.lastReplyId,
        lastActivity: row.lastReplyAt,
        preview: row.lastReplyText,
        isActive: false,
        isAwaitingInput: false,
        unreadCount: 0,
        participants: row.repliers,
      },
    })
  }
  const tab = tabs.find((item) => item.kind === 'utility' && item.id === 'threads')
  const view = (tab?.kind === 'utility' ? (tab.target as ThreadView | null) : null) ?? { kind: 'index' as const }
  const isOpen = !!tab && selected === tab.key && !hidden
  const open = (target: ThreadView) => tray.openUtility('threads', target)
  const close = () => {
    if (tab) tray.close(tab.key)
  }
  return {
    agentName: agent?.name,
    chats: [...side.chats, ...human].sort((a, b) => b.summary.lastActivity.localeCompare(a.summary.lastActivity)),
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
    openThread: (parent: ApiMessage) => open({ kind: 'human', parent }),
  }
}

export type ThreadModel = ReturnType<typeof useThreadModel>

function ThreadScope(props: Scope) {
  const model = useThreadModel(props)
  const slot = useHeaderTraySlot()
  const navigate = useNavigate()
  const target = useSearch({ strict: false, select: (search) => search.sideChatId })
  const quote = useLocation({ select: (location) => location.state.citation })
  const consumed = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!target) {
      consumed.current = undefined
      return
    }
    if (model.side.loading || model.side.error || consumed.current === target) return
    // Opening the tray synchronously updates the model before the router
    // removes the target. Consume it once until that navigation completes.
    consumed.current = target
    const child = model.side.chats.find((c) => c.id === target)
    if (child)
      model.open({
        kind: 'chat',
        id: child.id,
        parent: child.parent,
        excerpt: quote?.threadId === target ? quote : undefined,
      })
    else toast('Thread unavailable')
    void navigate({
      to: '.',
      replace: true,
      search: (prev: Record<string, unknown>) => ({ ...prev, sideChatId: undefined }),
      state: (prev) => ({ ...prev, citation: undefined }),
    })
  }, [target, model, quote, navigate])
  return (
    <ThreadContext.Provider value={model}>
      {slot &&
        createPortal(
          <button
            type="button"
            data-opens-thread=""
            onClick={() => model.open({ kind: 'index' })}
            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs hover:bg-muted"
            aria-label="Threads"
          >
            <MessagesCircleIcon className="size-4" /> Threads
            {!!model.chats.length && (
              <span className="rounded bg-muted px-1 text-muted-foreground">{model.chats.length}</span>
            )}
          </button>,
          slot,
        )}
      {props.children}
    </ThreadContext.Provider>
  )
}

export function ThreadProvider(props: Omit<Scope, 'sessionId'> & { sessionId: string | null }) {
  const { user } = useUser()
  const tray = useSessionTray()
  return tray && props.sessionId ? (
    <ThreadScope
      key={JSON.stringify([user?.id, props.agentSlug, props.sessionId])}
      {...props}
      sessionId={props.sessionId}
    />
  ) : (
    props.children
  )
}
