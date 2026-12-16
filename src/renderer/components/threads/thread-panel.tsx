import { agentComesLast } from '@shared/lib/session-threads/thread-history'
import { useModelSettings } from '@renderer/hooks/use-settings'
import { findCatalogModel } from '../messages/composer-options'
import { useThreadSourceMatches } from '@renderer/hooks/use-session-threads'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip'
import { ArrowLeft, ArrowUpRight, MessageCirclePlus, Pencil, Search, X, Info } from 'lucide-react'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useOptionalThread, type ThreadModel } from '@renderer/context/thread-context'
import { parseCitations, readableCitations } from '@shared/lib/utils/citations'
import { captureExcerpt } from '../messages/citation'
import { ThreadTrayContent } from './thread-tray-content'
import { sourceText, useSideChatPage, type Discussion } from '@renderer/hooks/use-side-chats'
import { ThreadPreview } from './thread-preview'
import { ConversationRow } from '../tray/conversation-row'

const headerButton =
  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md p-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground'

export function ThreadPanel() {
  const model = useOptionalThread()
  if (!model) return <div className="p-4 text-sm">Open a session to see its threads.</div>
  const view = model.view
  const id = view.kind === 'chat' ? view.id : model.parent?.id
  return <SidePanel key={JSON.stringify([model.me.id, model.sessionId, view.kind, id])} model={model} />
}

function HeaderAction({ label, onClick, icon }: { label: string; onClick: () => void; icon: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="w-7 shrink-0 px-0 text-muted-foreground"
          icon={icon}
          aria-label={label}
          onClick={onClick}
        />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}

function ModelHint({ model }: { model: string }) {
  const { data } = useModelSettings()
  const label =
    data?.llmProviderStatus?.map((provider) => findCatalogModel(model, provider.catalog ?? [])?.label).find(Boolean) ??
    model
  return (
    <Tooltip openOnTap>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="w-7 shrink-0 px-0 text-muted-foreground"
          icon={<Info />}
          aria-label="Thread model"
        />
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

function SidePanel({ model }: { model: ThreadModel }) {
  const { parent, view, agentSlug, sessionId, canReply, open } = model
  const [editing, setEditing] = useState(false)
  const [search, setSearch] = useState('')
  const navigate = useNavigate()
  const listing = view.kind === 'index' || view.kind === 'chooser'
  const siblings = parent ? model.byAnchor.get(parent.id) : undefined
  const id = view.kind === 'chat' ? view.id : undefined
  const childId = id && model.childFor.get(id)
  const [filter, setFilter] = useState('')
  useEffect(() => {
    if (!search.trim()) return setFilter('')
    const delay = AbortSignal.timeout(250)
    const apply = () => setFilter(search.trim())
    delay.addEventListener('abort', apply)
    return () => delay.removeEventListener('abort', apply)
  }, [search])
  const missingSources = useMemo(
    () => Array.from(model.discussions.values()).some(item => item.parent.createdAt.getTime() === 0),
    [model.discussions],
  )
  const earlier = useThreadSourceMatches(agentSlug, sessionId, listing && missingSources ? filter : '')
  const page = useSideChatPage(model.side, model.isOpen && (listing || !!childId), {
    search: listing ? filter : '',
    childId: childId || undefined,
    anchorId: view.kind === 'chooser' ? view.parent.id : undefined,
  })
  const chat = childId ? page.chats[0] : undefined
  const discussion = id ? model.discussions.get(id) : undefined
  const title = listing ? 'Threads' : (chat?.title ?? discussion?.title ?? 'New thread')
  const selectedModel = discussion?.model ?? chat?.model
  const matching = useMemo(() => {
    if (!listing) return []
    const rows = new Map<string, Discussion>()
    const needle = filter.toLowerCase()
    for (const [key, item] of model.discussions) {
      if (parent && parent.id !== item.parent.id) continue
      if (
        needle && !earlier.data?.has(item.parent.id) &&
        ![sourceText(item.parent), item.summary.preview].some(text => text.toLowerCase().includes(needle))
      ) continue
      // A source match can fall outside the current page of agent titles.
      // Preserve both counts until the full activity row replaces this one.
      const child = model.childFor.get(key)
      const counts = child && model.side.byId.get(child)
      rows.set(key, counts ? {
        ...item,
        summary: {
          ...item.summary,
          replyCount: item.summary.replyCount + counts.replyCount,
          unreadCount: item.summary.unreadCount + counts.unreadCount,
        },
      } : item)
    }
    for (const child of page.chats) {
      const key = model.byChild.get(child.id) ?? child.discussionId ?? child.id
      const item = model.discussions.get(key)
      if (!item) {
        rows.set(key, { ...child, id: key })
        continue
      }
      const a = child.summary
      const b = item.summary
      const latest = a.replyCount && agentComesLast(a.lastActivity, b.lastActivity) ? a : b
      rows.set(key, {
        ...item,
        title: child.title,
        summary: {
          ...latest,
          participants: b.participants,
          replyCount: a.replyCount + b.replyCount,
          unreadCount: a.unreadCount + b.unreadCount,
          isActive: a.isActive,
          isAwaitingInput: a.isAwaitingInput,
        },
      })
    }
    return [...rows.values()].sort((a, b) => b.summary.lastActivity.localeCompare(a.summary.lastActivity))
  }, [filter, listing, parent, model.discussions, model.byChild, model.childFor, model.side.byId, page.chats, earlier.data])
  const start = parent && canReply && (listing || chat || discussion) && (
    <button
      type="button"
      className={headerButton}
      title="Start another thread from the original message"
      onClick={() => model.start(parent)}
    >
      <MessageCirclePlus className="size-3.5" />
      New thread
    </button>
  )

  function jump() {
    if (!parent) return
    if (parent.type === 'user') {
      void navigate({
        to: '/agents/$slug/sessions/$sessionId',
        params: { slug: agentSlug, sessionId },
        search: { message: parent.id },
      })
      return
    }
    const source = Array.from(document.querySelectorAll<HTMLElement>('[data-quote-source]')).find(
      (node) => node.dataset.quoteSource === parent.id && node.dataset.session === sessionId && !node.dataset.thread,
    )
    const text = source?.textContent || parent.content.text
    const citation = captureExcerpt({ sessionId, agentSlug, messageId: parent.id }, text, 0, text.length)
    void navigate({
      to: '/agents/$slug/sessions/$sessionId',
      params: { slug: agentSlug, sessionId },
      search: { message: parent.id },
      state: { citation },
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm" data-testid="side-panel">
      <TooltipProvider delayDuration={150}>
        <div className="flex min-h-12 shrink-0 items-center gap-1 border-b px-3">
          {parent && (
            <HeaderAction
              label="Back to threads"
              icon={<ArrowLeft />}
              onClick={() =>
                open(!listing && siblings && siblings.length > 1 ? { kind: 'chooser', parent } : { kind: 'index' })
              }
            />
          )}
          {editing && chat ? (
            <input
              autoFocus
              aria-label="Thread title"
              className="min-w-0 flex-1 rounded border bg-background p-1"
              defaultValue={title}
              maxLength={120}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.currentTarget.value = title
                  setEditing(false)
                }
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
              onBlur={(e) => {
                const next = e.currentTarget.value.trim()
                if (next) void model.side.rename(chat.id, next).catch(() => toast.error('Could not rename thread.'))
                setEditing(false)
              }}
            />
          ) : (
            <h2 className="truncate px-1 font-semibold" title={title}>
              {title}
            </h2>
          )}
          {!editing && selectedModel && <ModelHint model={selectedModel} />}
          {canReply && chat && !editing && (
            <HeaderAction label="Rename thread" icon={<Pencil />} onClick={() => setEditing(true)} />
          )}
          <div className="flex-1" />
          {start}
          {parent && <HeaderAction label="Show original message" icon={<ArrowUpRight />} onClick={jump} />}
          <HeaderAction label="Close thread panel" icon={<X />} onClick={model.close} />
        </div>
      </TooltipProvider>
      {view.kind === 'chat' ? (
        <ThreadTrayContent
          model={model}
          parent={view.parent}
          discussionId={view.id}
          childId={childId || undefined}
          chat={chat}
        />
      ) : (
        <>
          {!parent && (
            <label className="mx-4 mt-3 flex items-center gap-2 rounded-lg border px-2 py-1.5 text-muted-foreground">
              <Search className="size-4" />
              <input
                maxLength={200}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search threads"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </label>
          )}
          <div className="min-h-0 overflow-y-auto p-3">
            {model.humanError && !parent && (
              <p role="alert">
                Could not load threads. <button onClick={() => void model.retryHuman()}>Retry</button>
              </p>
            )}
            {page.isError && (
              <p role="alert">
                Could not load agent history. <button onClick={() => void page.refetch()}>Retry</button>
              </p>
            )}
            {earlier.isError && (
              <p role="alert">
                Could not search earlier messages. <button onClick={() => void earlier.refetch()}>Retry</button>
              </p>
            )}
            {!earlier.isError && !earlier.isLoading && !page.isError && !page.isLoading && !matching.length && (
              <p className="p-4 text-center text-muted-foreground">
                {search ? 'No matching threads.' : 'Hover over a message and choose Reply.'}
              </p>
            )}
            {(page.isLoading || earlier.isLoading) && <p role="status">Loading…</p>}
            {matching.map((item) => {
              const { summary, parent } = item
              const preview = parseCitations(summary.preview)
              const excerpt = readableCitations(preview.cleanText, preview.citations)
              return (
                <ConversationRow
                  key={item.id}
                  title={item.title}
                  people={summary.participants}
                  context={[
                    summary.isAwaitingInput ? 'Needs input' : summary.isActive ? 'Working…' : '',
                    summary.unreadCount ? summary.unreadCount + ' unread' : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  replyCount={summary.replyCount}
                  lastActivityAt={new Date(summary.lastActivity)}
                  preview={excerpt && <ThreadPreview text={excerpt} />}
                  testId="thread-row"
                  onOpen={() => open({ kind: 'chat', parent, id: item.id })}
                />
              )
            })}
            {page.hasNextPage && (
              <Button variant="ghost" disabled={page.isFetchingNextPage} onClick={() => void page.fetchNextPage()}>
                Load more threads
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
