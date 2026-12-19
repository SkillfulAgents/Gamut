import { useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowUpRight, ChevronRight, Info, MessageCirclePlus, Pencil, X } from 'lucide-react'
import type { ApiMessage } from '@shared/lib/types/api'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { findCatalogModel } from '@renderer/components/messages/composer-options'
import { formatCompactDistance } from '@renderer/components/connections/utils'
import type { TrayPanelProps } from '@renderer/components/tray/tray-resident'
import { useSessionTray } from '@renderer/context/session-tray-context'
import { useUser } from '@renderer/context/user-context'
import { useMessages } from '@renderer/hooks/use-messages'
import { useMinuteClock } from '@renderer/hooks/use-minute-clock'
import { useSession, useUpdateSessionName } from '@renderer/hooks/use-sessions'
import { useSessionThreads } from '@renderer/hooks/use-session-threads'
import { useModelSettings } from '@renderer/hooks/use-settings'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import { ReplyInMain } from './reply-in-main'
import { ThreadConversation } from './thread-conversation'

/** What the drawer's Threads tab shows. Null is every thread of the session. */
export type ThreadTarget =
  | { view: 'list'; anchorMessageUuid: string }
  | { view: 'thread'; threadId: string }
  /** A thread on `anchor` that its first message creates; `threadId` from then on. `key` names it across that change. */
  | { view: 'new'; key: string; anchor: ApiMessage; threadId?: string }

const UNTITLED_THREAD = 'New thread'

function HeaderAction({ label, onClick, icon }: { label: string; onClick: () => void; icon: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="xs" className="w-7 shrink-0 px-0 text-muted-foreground" icon={icon} aria-label={label} onClick={onClick} />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}

/** The model a thread runs on, read-only: it took its parent's when it started, and the reply box has no picker. */
function ModelHint({ model }: { model: string }) {
  const { data } = useModelSettings()
  const label = data?.llmProviderStatus?.map((provider) => findCatalogModel(model, provider.catalog ?? [])?.label).find(Boolean) ?? model
  return (
    <Tooltip openOnTap>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="xs" className="w-7 shrink-0 px-0 text-muted-foreground" icon={<Info />} aria-label="Thread model" />
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-72 border bg-popover text-popover-foreground shadow-md">
        <div className="flex justify-between gap-3">
          <span>Thread model</span>
          <strong className="break-all">{label}</strong>
        </div>
        <div className="mt-1 text-muted-foreground">Inherited from main when this thread started.</div>
      </TooltipContent>
    </Tooltip>
  )
}

/** The drawer's Threads tab: the session's threads, those on one message, or one thread. */
export function ThreadPanel({ agentSlug, sessionId, target, openDetail }: TrayPanelProps<ThreadTarget | null>) {
  const threads = useSessionThreads(agentSlug, sessionId)
  const { canUseAgent } = useUser()
  const canReply = canUseAgent(agentSlug)
  const navigate = useNavigate()
  const tray = useSessionTray()
  const threadsTab = () => tray?.snapshot().tabs.find((entry) => entry.kind === 'utility' && entry.id === 'threads')
  const close = () => {
    const tab = threadsTab()
    if (tab) tray?.close(tab.key)
  }

  const listing = !target || target.view === 'list'
  const threadId = listing ? undefined : target.threadId
  const thread = threads.data?.find((entry) => entry.id === threadId)
  const anchorMessageUuid = !target ? undefined
    : target.view === 'list' ? target.anchorMessageUuid
    : target.view === 'new' ? target.anchor.id
    : thread?.anchorMessageUuid
  // A new thread carries its message; any other is looked up in what the main chat has loaded.
  const { data: parentMessages } = useMessages(sessionId, agentSlug)
  const anchor = target?.view === 'new' ? target.anchor : parentMessages?.find((message): message is ApiMessage =>
    message.id === anchorMessageUuid && (message.type === 'user' || message.type === 'assistant'))
  const onMessage = anchorMessageUuid ? threads.data?.filter((entry) => entry.anchorMessageUuid === anchorMessageUuid) : undefined

  // A thread starts on its parent's model and keeps it: shown once the thread exists.
  const { data: session } = useSession(threadId ?? null, agentSlug)
  const rename = useUpdateSessionName()
  const [editing, setEditing] = useState(false)
  const title = listing ? 'Threads' : thread?.name || UNTITLED_THREAD

  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm" data-testid="thread-panel">
      <TooltipProvider delayDuration={150}>
        <div className="flex min-h-12 shrink-0 items-center gap-1 border-b px-3">
          {anchorMessageUuid && (
            <HeaderAction
              label="Back to threads"
              icon={<ArrowLeft />}
              // From one of several threads on a message, back to those; from anywhere else, to all of them.
              onClick={() => openDetail(!listing && onMessage && onMessage.length > 1 ? { view: 'list', anchorMessageUuid } : null)}
            />
          )}
          {editing && threadId ? (
            <input
              autoFocus
              aria-label="Thread title"
              className="min-w-0 flex-1 rounded border bg-background p-1"
              defaultValue={title}
              maxLength={120}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.currentTarget.value = title
                  setEditing(false)
                }
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
              onBlur={(event) => {
                const name = event.currentTarget.value.trim()
                if (name && name !== thread?.name) rename.mutate({ sessionId: threadId, agentSlug, name })
                setEditing(false)
              }}
            />
          ) : (
            <h2 className="truncate px-1 font-semibold" title={title}>{title}</h2>
          )}
          {!editing && threadId && session?.model && <ModelHint model={session.model} />}
          {canReply && threadId && !editing && <HeaderAction label="Rename thread" icon={<Pencil />} onClick={() => setEditing(true)} />}
          <div className="flex-1" />
          {anchor && canReply && (listing || threadId) && (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md p-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground"
              title="Start another thread from the original message"
              onClick={() => openDetail({ view: 'new', key: crypto.randomUUID(), anchor })}
            >
              <MessageCirclePlus className="size-3.5" />
              New thread
            </button>
          )}
          {anchorMessageUuid && (
            <HeaderAction
              label="Show original message"
              icon={<ArrowUpRight />}
              // The session view lands its transcript on `?message=` and drops it from the URL.
              onClick={() => void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, message: anchorMessageUuid }) })}
            />
          )}
          <HeaderAction label="Close thread panel" icon={<X />} onClick={close} />
        </div>
      </TooltipProvider>
      {listing ? (
        <ThreadList
          threads={onMessage ?? threads.data}
          isError={threads.isError}
          onRetry={() => void threads.refetch()}
          onOpen={(id) => openDetail({ view: 'thread', threadId: id })}
        />
      ) : (
        <>
        {canReply && thread && <ReplyInMain sessionId={sessionId} threadId={thread.id} title={thread.name} onShared={close} />}
        <ThreadConversation
          // The same conversation before and after its first reply creates the thread: the reply box keeps its focus.
          key={target.view === 'new' ? target.key : target.threadId}
          agentSlug={agentSlug}
          parentSessionId={sessionId}
          threadId={threadId ?? null}
          thread={thread}
          anchorMessageUuid={anchorMessageUuid}
          anchor={anchor}
          canReply={canReply}
          onThreadCreated={(id) => {
            // The first reply is sent behind its entry, so this can run after the person went back or opened
            // another thread. Opening a target selects the tab and shows the drawer: only the tab's target
            // as it is now says whether this thread is still the one on show.
            const tab = threadsTab()
            const shown = tab?.kind === 'utility' ? tab.target as ThreadTarget | null : null
            if (target.view === 'new' && shown?.view === 'new' && shown.key === target.key) openDetail({ ...shown, threadId: id })
          }}
          onRead={() => void threads.refetch()}
        />
        </>
      )}
    </div>
  )
}

function ThreadList({ threads, isError, onRetry, onOpen }: {
  threads: SessionThread[] | undefined
  isError: boolean
  onRetry: () => void
  onOpen: (threadId: string) => void
}) {
  // Keeps "5m ago" current while the list is open.
  useMinuteClock()
  return (
    <div className="min-h-0 overflow-y-auto p-3">
      {isError && !threads && (
        <p role="alert">
          Could not load threads. <Button type="button" variant="link" size="sm" onClick={onRetry}>Retry</Button>
        </p>
      )}
      {!isError && !threads && <p role="status">Loading…</p>}
      {threads?.length === 0 && <p className="p-4 text-center text-muted-foreground">Hover over a message and choose Reply.</p>}
      {threads?.map((thread) => {
        // What is happening in it, quieter than the title.
        const state = [thread.isAwaitingInput ? 'Needs input' : thread.isActive ? 'Working…' : '', thread.hasUnread ? 'Unread' : ''].filter(Boolean).join(' · ')
        return (
          <button
            key={thread.id}
            type="button"
            onClick={() => onOpen(thread.id)}
            className="group/row w-full rounded-lg border border-border/60 px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
            data-testid="thread-row"
          >
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{thread.name}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100" aria-hidden />
            </span>
            {state && <span className="mt-0.5 block truncate text-xs text-muted-foreground/80">{state}</span>}
            <span className="mt-2 block text-xs text-muted-foreground">{formatCompactDistance(new Date(thread.lastActivityAt))}</span>
          </button>
        )
      })}
    </div>
  )
}
