import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowUpRight, ChevronRight, Pencil, X } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { personColorOf } from '@shared/lib/person-color'
import { pickRuntimeOptions } from '@shared/lib/container/runtime-options'
import { stripMarkdownPreview } from '@shared/lib/markdown-preview'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { PendingRequestStack } from '@shared/lib/tools/requests/pending-request-stack'
import { renderPendingRequest } from '@shared/lib/tools/requests/pending-request-renderer'
import { PendingRequestErrorBoundary } from '@shared/lib/tools/requests/pending-request-error-boundary'
import { usePendingRequests } from '@shared/lib/tools/requests/use-pending-requests'
import type { ApiMessage } from '@shared/lib/types/api'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { formatCompactDistance } from '@renderer/components/connections/utils'
import { MessageList } from '@renderer/components/messages/message-list'
import { MessageInput } from '@renderer/components/messages/message-input'
import { GhostMessageItem } from '@renderer/components/messages/ghost-message-item'
import { AgentActivityIndicator } from '@renderer/components/messages/agent-activity-indicator'
import type { PendingMessage } from '@renderer/components/messages/pending-message'
import { ProviderErrorPlacement } from '@renderer/components/provider-error/provider-error-placement'
import type { TrayPanelProps } from '@renderer/components/tray/tray-resident'
import { SessionBackgroundTasksProvider } from '@renderer/context/session-background-tasks-context'
import { useSessionTray, WithoutSessionTray } from '@renderer/context/session-tray-context'
import { WithoutThreads } from '@renderer/context/thread-context'
import { useUser } from '@renderer/context/user-context'
import { useMessages } from '@renderer/hooks/use-messages'
import { useMinuteClock } from '@renderer/hooks/use-minute-clock'
import { useMarkSessionNotificationsRead } from '@renderer/hooks/use-notifications'
import { useSession, useSetSessionMarkedUnread, useUpdateSessionName } from '@renderer/hooks/use-sessions'
import { useSessionThreads } from '@renderer/hooks/use-session-threads'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'

/** What the drawer's Threads tab shows. Null is every thread of the session. */
export type ThreadTarget =
  | { view: 'list'; anchorMessageUuid: string }
  | { view: 'thread'; threadId: string }
  /** A thread on `anchor` that its first message creates; `threadId` from then on. `key` names it across that change. */
  | { view: 'new'; key: string; anchor: ApiMessage; threadId?: string }

/**
 * A transcript in the drawer has no floating header to reach under (see
 * agent-sessions-tray-content), and none to clear either: the list's own top
 * padding is sized for the page's header.
 */
const DRAWER_TRANSCRIPT_STYLE = { '--header-overlap': '0px' } as CSSProperties
const DRAWER_TRANSCRIPT_CLASS = '[&_[role=log]]:!pt-3'

const UNTITLED_THREAD = 'New thread'

/** The drawer's Threads tab: the session's threads, or one of them shown as the session it is. */
export function ThreadPanel({ agentSlug, sessionId, target, openDetail }: TrayPanelProps<ThreadTarget | null>) {
  const threads = useSessionThreads(agentSlug, sessionId)
  const tray = useSessionTray()
  const close = () => {
    const tab = tray?.snapshot().tabs.find((entry) => entry.kind === 'utility' && entry.id === 'threads')
    if (tab) tray?.close(tab.key)
  }

  if (!target || target.view === 'list') {
    const anchorMessageUuid = target?.anchorMessageUuid
    return (
      <PanelFrame
        title={anchorMessageUuid ? 'Threads on this message' : 'Threads'}
        onBack={anchorMessageUuid ? () => openDetail(null) : undefined}
        onClose={close}
      >
        <ThreadList
          threads={anchorMessageUuid ? threads.data?.filter((thread) => thread.anchorMessageUuid === anchorMessageUuid) : threads.data}
          isError={threads.isError}
          onOpen={(threadId) => openDetail({ view: 'thread', threadId })}
        />
      </PanelFrame>
    )
  }

  const thread = threads.data?.find((entry) => entry.id === target.threadId)
  return (
    <ThreadConversation
      // The same conversation before and after its first message creates the thread: the composer keeps its focus.
      key={target.view === 'new' ? target.key : target.threadId}
      agentSlug={agentSlug}
      parentSessionId={sessionId}
      threadId={target.threadId ?? null}
      thread={thread}
      anchorMessageUuid={target.view === 'new' ? target.anchor.id : thread?.anchorMessageUuid}
      knownAnchor={target.view === 'new' ? target.anchor : undefined}
      onThreadCreated={(threadId) => { if (target.view === 'new') openDetail({ ...target, threadId }) }}
      onRenamed={() => void threads.refetch()}
      onRead={() => void threads.refetch()}
      onBack={() => openDetail(null)}
      onClose={close}
    />
  )
}

function HeaderButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button type="button" variant="ghost" size="xs" className="w-7 shrink-0 px-0 text-muted-foreground" aria-label={label} title={label} onClick={onClick}>
      {children}
    </Button>
  )
}

function PanelFrame({ title, titleSlot, onBack, onClose, children }: {
  title: string
  /** In place of the title: the rename field and its button. */
  titleSlot?: ReactNode
  onBack?: () => void
  onClose: () => void
  children: ReactNode
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm" data-testid="thread-panel">
      <div className="flex min-h-12 shrink-0 items-center gap-1 border-b px-3">
        {onBack && <HeaderButton label="All threads" onClick={onBack}><ArrowLeft /></HeaderButton>}
        {titleSlot ?? <h2 className="min-w-0 truncate px-1 text-sm font-medium" title={title}>{title}</h2>}
        <div className="flex-1" />
        <HeaderButton label="Close threads" onClick={onClose}><X /></HeaderButton>
      </div>
      {children}
    </div>
  )
}

function ThreadList({ threads, isError, onOpen }: {
  threads: SessionThread[] | undefined
  isError: boolean
  onOpen: (threadId: string) => void
}) {
  // Keeps "5m ago" current while the list is open.
  useMinuteClock()
  if (!threads?.length) {
    return (
      <p className="px-4 py-3 text-xs text-muted-foreground" role={isError ? 'alert' : undefined}>
        {isError ? 'Could not load threads.' : threads ? 'No threads yet. Hover over a message and choose Reply.' : 'Loading threads…'}
      </p>
    )
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto px-2 py-3" data-testid="thread-list">
      {threads.map((thread) => (
        <button
          key={thread.id}
          type="button"
          onClick={() => onOpen(thread.id)}
          data-testid="thread-row"
          className="group flex w-full items-center gap-2 rounded-item px-2 py-2 text-left transition-colors hover:bg-muted/60"
        >
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className={cn('truncate text-[13px]/5 text-foreground', thread.hasUnread && 'font-medium')}>{thread.name || UNTITLED_THREAD}</span>
              {thread.hasUnread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" role="img" aria-label="Unread" data-testid="thread-unread" />}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {thread.isAwaitingInput ? 'Input needed · ' : thread.isActive ? 'Working… · ' : ''}
              {formatCompactDistance(new Date(thread.lastActivityAt))}
            </span>
          </span>
          <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
        </button>
      ))}
    </div>
  )
}

interface ThreadConversationProps {
  agentSlug: string
  parentSessionId: string
  /** The child session. Null until the first message creates it. */
  threadId: string | null
  /** Its row in the session's thread list, once that has loaded. */
  thread: SessionThread | undefined
  anchorMessageUuid: string | undefined
  /** The message a new thread was started from; an existing thread's is looked up in the parent's loaded messages. */
  knownAnchor: ApiMessage | undefined
  onThreadCreated: (threadId: string) => void
  onRenamed: () => void
  onRead: () => void
  onBack: () => void
  onClose: () => void
}

/**
 * One thread, drawn as the session it is: the main chat's message list and
 * composer on the child's id. Its pending messages are kept here, because the
 * main chat's store only knows the session in the URL.
 */
function ThreadConversation({
  agentSlug, parentSessionId, threadId, thread, anchorMessageUuid, knownAnchor, onThreadCreated, onRenamed, onRead, onBack, onClose,
}: ThreadConversationProps) {
  const { user, isAuthMode, canUseAgent } = useUser()
  const canReply = canUseAgent(agentSlug)

  const [pendingMessages, setPendingMessages] = useState<PendingMessage[]>([])
  const onMessageSent = useCallback((content: string, localId: string, queued: boolean) => {
    const sender = isAuthMode && user
      ? { id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) }
      : undefined
    setPendingMessages((current) => [...current, { localId, text: content, sentAt: Date.now(), queued, sender }])
  }, [isAuthMode, user])
  const onMessageUuidAssigned = useCallback((localId: string, uuid: string, queued: boolean) => {
    setPendingMessages((current) => current.map((message) => (message.localId === localId ? { ...message, uuid, queued } : message)))
  }, [])
  // Also a failed send's: its text goes back to the composer.
  const onPendingMessageAppeared = useCallback((localId: string) => {
    setPendingMessages((current) => (current.some((message) => message.localId === localId) ? current.filter((message) => message.localId !== localId) : current))
  }, [])

  const { items: pendingRequests, count: pendingRequestCount } = usePendingRequests({
    sessionId: threadId,
    agentSlug,
    pendingUserMessages: pendingMessages,
  })

  // A thread starts on its parent's model; from its first message it has its own.
  const { data: session } = useSession(threadId ?? parentSessionId, agentSlug)
  const runtimeOptions = useMemo(() => (session ? pickRuntimeOptions(session) : undefined), [session])
  const newThread = useMemo(
    () => (anchorMessageUuid ? { parentSessionId, anchorMessageUuid } : undefined),
    [parentSessionId, anchorMessageUuid],
  )

  // Open in a visible drawer is read, as a session open on the page is.
  const { mutateAsync: markNotificationsRead } = useMarkSessionNotificationsRead()
  const { mutateAsync: setMarkedUnread } = useSetSessionMarkedUnread()
  const hasUnread = thread?.hasUnread ?? false
  useEffect(() => {
    if (!threadId || !hasUnread) return
    const markRead = () => {
      if (document.visibilityState !== 'visible') return
      void Promise.allSettled([
        markNotificationsRead(threadId),
        setMarkedUnread({ sessionId: threadId, agentSlug, markedUnread: false }),
      ]).then(onRead)
    }
    markRead()
    document.addEventListener('visibilitychange', markRead)
    return () => document.removeEventListener('visibilitychange', markRead)
  }, [threadId, hasUnread]) // eslint-disable-line react-hooks/exhaustive-deps -- once per unread thread, as SessionView does per session

  const rename = useUpdateSessionName()
  const [renaming, setRenaming] = useState(false)
  const title = thread?.name || UNTITLED_THREAD

  return (
    <PanelFrame
      title={title}
      onBack={onBack}
      onClose={onClose}
      titleSlot={threadId && canReply ? (
        renaming ? (
          <Input
            autoFocus
            aria-label="Thread name"
            className="h-7 min-w-0 flex-1 px-2 text-sm"
            defaultValue={thread?.name ?? ''}
            maxLength={120}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
              if (event.key === 'Escape') {
                event.currentTarget.value = ''
                event.currentTarget.blur()
              }
            }}
            onBlur={(event) => {
              const name = event.currentTarget.value.trim()
              if (name && name !== thread?.name) rename.mutate({ sessionId: threadId, agentSlug, name }, { onSuccess: onRenamed })
              setRenaming(false)
            }}
          />
        ) : (
          <>
            <h2 className="min-w-0 truncate px-1 text-sm font-medium" title={title}>{title}</h2>
            <HeaderButton label="Rename thread" onClick={() => setRenaming(true)}><Pencil /></HeaderButton>
          </>
        )
      ) : undefined}
    >
      <ThreadSource agentSlug={agentSlug} parentSessionId={parentSessionId} anchorMessageUuid={anchorMessageUuid} knownAnchor={knownAnchor} />
      <div className={cn('flex min-h-0 flex-1 flex-col', DRAWER_TRANSCRIPT_CLASS)} style={DRAWER_TRANSCRIPT_STYLE}>
        {threadId ? (
          // The child's own drawer state and threads are not offered from inside its parent's drawer.
          <WithoutSessionTray>
            <WithoutThreads>
              <SessionBackgroundTasksProvider sessionId={threadId} agentSlug={agentSlug}>
                <MessageList
                  sessionId={threadId}
                  agentSlug={agentSlug}
                  readOnly={!canReply}
                  pendingUserMessages={pendingMessages}
                  pendingRequestCount={pendingRequestCount}
                  onPendingMessageAppeared={onPendingMessageAppeared}
                />
                <AgentActivityIndicator sessionId={threadId} agentSlug={agentSlug} />
              </SessionBackgroundTasksProvider>
            </WithoutThreads>
          </WithoutSessionTray>
        ) : (
          // Until the thread exists there is no transcript to mount; its first message shows here as the list will show it.
          <div className="min-h-0 flex-1 overflow-y-auto" data-testid="thread-new">
            <div className="mx-auto w-full max-w-[720px] space-y-4 px-4 pt-3">
              {pendingMessages.map((pending) => (
                <div key={pending.localId} data-testid="pending-user-message">
                  <GhostMessageItem id={pending.localId} text={pending.text} sentAt={pending.sentAt} sender={pending.sender} agentSlug={agentSlug} />
                </div>
              ))}
            </div>
          </div>
        )}
        {threadId && pendingRequestCount > 0 && (
          <div className="px-4 pb-4" data-testid="pending-request-slot">
            <PendingRequestStack>
              {pendingRequests.map((request) => (
                <PendingRequestErrorBoundary key={request.key} sessionId={threadId} agentSlug={agentSlug} onDismiss={request.onComplete} itemId={request.key} kind={request.kind}>
                  {renderPendingRequest(request, { sessionId: threadId, agentSlug, readOnly: !canReply })}
                </PendingRequestErrorBoundary>
              ))}
            </PendingRequestStack>
          </div>
        )}
        {/* One tree position before and after the thread exists, and behind a request card: the composer and its draft stay mounted. */}
        {canReply && (
          <div className="shrink-0 pb-3" hidden={pendingRequestCount > 0}>
            <ProviderErrorPlacement placement="composer" sessionId={threadId} agentSlug={agentSlug}>
              {({ displaced }) => (
                <MessageInput
                  sessionId={threadId}
                  agentSlug={agentSlug}
                  thread={newThread}
                  onSessionCreated={onThreadCreated}
                  onMessageSent={onMessageSent}
                  onMessageUuidAssigned={onMessageUuidAssigned}
                  onMessageFailed={onPendingMessageAppeared}
                  initialRuntimeOptions={runtimeOptions}
                  suspended={pendingRequestCount > 0 || displaced}
                />
              )}
            </ProviderErrorPlacement>
          </div>
        )}
      </div>
    </PanelFrame>
  )
}

/** The message the thread is on, folded to two lines, and the way to it in the main chat. */
function ThreadSource({ agentSlug, parentSessionId, anchorMessageUuid, knownAnchor }: {
  agentSlug: string
  parentSessionId: string
  anchorMessageUuid: string | undefined
  knownAnchor: ApiMessage | undefined
}) {
  const navigate = useNavigate()
  const { data: parentMessages } = useMessages(parentSessionId, agentSlug)
  const anchor = knownAnchor ?? parentMessages?.find((message): message is ApiMessage =>
    message.id === anchorMessageUuid && (message.type === 'user' || message.type === 'assistant'))
  const preview = useMemo(() => {
    if (!anchor) return ''
    return stripMarkdownPreview(anchor.type === 'user' ? parseUserMessageParts(anchor.content.text).text : anchor.content.text).slice(0, 400)
  }, [anchor])
  if (!anchorMessageUuid) return null
  return (
    <button
      type="button"
      // The session view lands its transcript on `?message=` and drops it from the URL.
      onClick={() => void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, message: anchorMessageUuid }) })}
      title="Show in conversation"
      data-testid="thread-source"
      className="group mx-3 mt-3 flex shrink-0 items-start gap-2 rounded-item border border-border/60 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/60"
    >
      <span dir="auto" className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]">
        {preview || 'Original message'}
      </span>
      <ArrowUpRight aria-hidden className="mt-0.5 h-3 w-3 shrink-0" />
    </button>
  )
}
