import { useCallback, useMemo } from 'react'
import { pickRuntimeOptions } from '@shared/lib/container/runtime-options'
import { personColorOf } from '@shared/lib/person-color'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { useUser } from '@renderer/context/user-context'
import { useSession } from '@renderer/hooks/use-sessions'
import { SideChatScope } from '@renderer/context/side-chat-scope'
import { WithoutSessionTray } from '@renderer/context/session-tray-context'
import type { PendingMessage } from '../messages/pending-message'
import { MessageInput } from '../messages/message-input'
import { SessionChatColumn } from '../layout/session-chat-column'
import { selectSource } from '../messages/citation-selection'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, MessageCirclePlus, Pencil, Search, X } from 'lucide-react'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useAgent } from '@renderer/hooks/use-agents'
import { useOptionalThread, type ThreadModel } from '@renderer/context/thread-context'
import { ReplyInMain } from './reply-in-main'
import { parseCitations, readableCitations } from '@shared/lib/utils/citations'
import { AgentFace } from '../agents/agent-face'
import { captureExcerpt } from '../messages/citation'
import { ThreadTrayContent } from './thread-tray-content'
import { type Discussion } from '@renderer/hooks/use-side-chats'
import { ThreadPreview } from './thread-preview'
import { ConversationRow } from '../tray/conversation-row'

const headerButton =
  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md p-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground'

export function ThreadPanel() {
  const model = useOptionalThread()
  if (!model) return <div className="p-4 text-sm">Open a session to see its threads.</div>
  if (model.view.kind === 'human')
    return <ThreadTrayContent agentSlug={model.agentSlug} sessionId={model.sessionId} onClose={model.close} />
  const id = model.view.kind === 'chat' ? model.view.id : undefined
  const chat = model.chats.find((item) => item.id === id)
  return <SidePanel key={id ?? model.view.kind + model.parent?.id} model={model} chat={chat} />
}

function SidePanel({ model, chat }: { model: ThreadModel; chat?: Discussion }) {
  const { parent, view, agentSlug, sessionId, canReply, open, chats } = model
  const { data } = useAgent(agentSlug)
  const agent = data?.avatar ? { ...data, avatar: data.avatar } : undefined
  const [editing, setEditing] = useState(false)
  const [search, setSearch] = useState('')
  const navigate = useNavigate()
  const listing = view.kind === 'index' || view.kind === 'chooser'
  const siblings = chats.filter((item) => item.parent.id === parent?.id)
  const agentName = model.agentName || 'the agent'
  const title = chat?.title || (view.kind === 'index' ? 'Threads' : listing ? `Threads with ${agentName}` : `New thread with ${agentName}`)
  const matching = (parent ? siblings : chats).filter((item) =>
    [item.title, item.parent.content.text, item.summary?.preview ?? ''].some((text) =>
      text.toLowerCase().includes(search.toLowerCase()),
    ),
  )
  const start = parent && canReply && (listing || chat) && (
    <button
      type="button"
      className={headerButton}
      title="Start another thread from the original answer"
      onClick={() => open({ kind: 'new', parent })}
    >
      <MessageCirclePlus className="size-3.5" />
      New thread
    </button>
  )

  function jump() {
    if (!parent) return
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
      <div className="flex min-h-12 shrink-0 items-center gap-1 border-b px-3">
        {parent && (
          <button
            type="button"
            className={headerButton}
            aria-label="Back to threads"
            onClick={() => open(!listing && siblings.length > 1 ? { kind: 'chooser', parent } : { kind: 'index' })}
          >
            <ArrowLeft className="size-4" />
          </button>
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
        {canReply && chat && !editing && (
          <button type="button" className={headerButton} aria-label="Rename thread" onClick={() => setEditing(true)}>
            <Pencil className="size-3.5" />
          </button>
        )}
        <div className="flex-1" />
        {start}
        <button type="button" aria-label="Close thread panel" className={headerButton} onClick={model.close}>
          <X className="size-4" />
        </button>
      </div>
      {parent && (
        <div className="shrink-0 border-b px-4 py-3">
          <button
            type="button"
            onClick={jump}
            aria-label="Show original answer"
            className="flex w-full items-start gap-2 text-left text-[13px] leading-5 text-muted-foreground hover:text-foreground"
          >
            {agent && <AgentFace agent={agent} size={21} className="shrink-0" />}
            <span className="line-clamp-3 min-w-0 flex-1">
              <ThreadPreview text={parent.content.text} />
            </span>
            <ArrowUpRight className="size-4 shrink-0" />
          </button>
        </div>
      )}
      {listing ? (
        <>
          {!parent && (
            <label className="mx-4 mt-3 flex items-center gap-2 rounded-lg border px-2 py-1.5 text-muted-foreground">
              <Search className="size-4" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search threads"
                className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </label>
          )}
          <div className="min-h-0 overflow-y-auto p-3">
            {model.side.error && (
              <p role="alert">
                Could not load threads with {agentName}. <button onClick={() => void model.side.refresh()}>Retry</button>
              </p>
            )}
            {!model.side.error && !model.side.loading && !matching.length && (
              <p className="p-4 text-center text-muted-foreground">
                {search
                  ? 'No matching threads.'
                  : 'Hover over a message and choose Reply in thread.'}
              </p>
            )}
            {matching.map((item) => {
              const { summary, parent } = item
              const preview = parseCitations(summary.preview)
              const excerpt = readableCitations(preview.cleanText, preview.citations)
              const human = parent.type === 'user'
              return (
                <ConversationRow
                  key={item.id}
                  title={item.title}
                  people={summary.participants}
                  context={[
                    human ? 'Teammates only' : `With ${agentName}`,
                    summary.isAwaitingInput ? 'Needs input' : summary.isActive ? 'Working…' : '',
                    summary.unreadCount ? summary.unreadCount + ' unread' : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  replyCount={summary.replyCount}
                  lastActivityAt={new Date(summary.lastActivity)}
                  preview={excerpt && <ThreadPreview text={excerpt} />}
                  testId={human ? 'thread-row' : 'side-chat-row'}
                  onOpen={() => open(human ? { kind: 'human', parent } : { kind: 'chat', parent, id: item.id })}
                />
              )
            })}
          </div>
        </>
      ) : (
        parent && <Conversation model={model} chat={chat} name={agentName} />
      )}
    </div>
  )
}

function Conversation({ model, chat, name }: { model: ThreadModel; chat?: Discussion; name: string }) {
  const { parent, agentSlug, sessionId, side, canReply } = model
  const { data: session } = useSession(sessionId, agentSlug)
  const footer = useRef<HTMLDivElement>(null)
  const request = useRef({ text: '', id: '' })
  if (!parent) return null
  if (model.view.kind === 'chat') {
    if (!chat) return <p className="p-4">{side.loading ? 'Loading…' : 'Thread unavailable.'}</p>
    return (
      <WithoutSessionTray allowFilePreview>
        <SideChatScope.Provider value={{ parent: sessionId, child: chat.id }}>
          <ChildChat model={model} chat={chat} />
        </SideChatScope.Provider>
      </WithoutSessionTray>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="mx-auto max-w-xs flex-1 py-7 text-center text-[13px] leading-5 text-muted-foreground">
        Ask {name} a follow-up. Your team can see this thread. Replies stay here until you share them in the main chat.
      </p>
      {canReply && (
        <div ref={footer}>
          <MessageInput
            sessionId={null}
            agentSlug={agentSlug}
            initialRuntimeOptions={session ? pickRuntimeOptions(session) : undefined}
            startSideChat={async (content, options) => {
              if (request.current.text !== content) request.current = { text: content, id: crypto.randomUUID() }
              const id = await side.start(content, parent.id, request.current.id, options)
              if (footer.current?.isConnected) model.open({ kind: 'chat', parent, id })
            }}
          />
        </div>
      )}
    </div>
  )
}

function ChildChat({ model, chat }: { model: ThreadModel; chat: Discussion }) {
  const { data: session } = useSession(chat.id, model.agentSlug)
  const pending = useOwnPendingMessages()
  const column = useRef<HTMLDivElement>(null)
  const latest = chat.summary.lastMessageUuid
  const read = useRef('')
  const excerpt = model.view.kind === 'chat' ? model.view.excerpt : undefined
  const target = useMemo(
    () =>
      excerpt
        ? { id: excerpt.messageId, excerpt: true, onSettled: () => requestAnimationFrame(() => selectSource(excerpt)) }
        : undefined,
    [excerpt],
  )
  useEffect(() => {
    const root = column.current
    if (!root || !latest || !chat.summary.unreadCount || !model.isOpen || read.current === latest) return
    let visible = false
    function acknowledge() {
      if (!latest || !visible || document.hidden || read.current === latest) return
      read.current = latest
      void model.side.read(chat.id, latest).catch(() => {
        read.current = ''
      })
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      acknowledge()
    })
    const watch = new MutationObserver(locate)
    function locate() {
      const row = root?.querySelector('[data-message-id="' + CSS.escape(latest!) + '"]')
      if (row) {
        watch.disconnect()
        observer.observe(row)
      }
    }
    watch.observe(root, { subtree: true, childList: true })
    locate()
    document.addEventListener('visibilitychange', acknowledge)
    return () => {
      observer.disconnect()
      watch.disconnect()
      document.removeEventListener('visibilitychange', acknowledge)
    }
  }, [latest, chat.id, chat.summary.unreadCount, model.side, model.isOpen])

  return (
    <div ref={column} className="relative flex min-h-0 flex-1 flex-col overflow-hidden [--header-overlap:0px]">
      {model.canReply && latest && (
        <ReplyInMain sessionId={model.sessionId} kind="agent" threadId={chat.id}
          title={chat.title} through={latest} onShared={model.close} />
      )}
      <SessionChatColumn
        sessionId={chat.id}
        agentSlug={model.agentSlug}
        pendingUserMessages={pending.messages}
        isViewOnly={!model.canReply}
        contextPercent={null}
        runtimeOptions={session ? pickRuntimeOptions(session) : undefined}
        onPendingMessageAppeared={pending.appeared}
        onMessageSent={pending.sent}
        onMessageUuidAssigned={pending.uuidAssigned}
        onMessageFailed={pending.appeared}
        messageTarget={target}
      />
    </div>
  )
}
function useOwnPendingMessages() {
  const { user, isAuthMode } = useUser()
  const [messages, setMessages] = useState<PendingMessage[]>([])
  const sent = useCallback(
    (text: string, localId: string, queued: boolean) => {
      const sender =
        isAuthMode && user
          ? {
              id: user.id,
              name: user.name,
              email: user.email,
              image: getUserImage(user),
              avatarColor: personColorOf(user.avatarColor),
            }
          : undefined
      setMessages((all) => [...all, { localId, text, sentAt: Date.now(), queued, sender }])
    },
    [isAuthMode, user],
  )
  const uuidAssigned = useCallback((localId: string, uuid: string, queued: boolean) => {
    setMessages((all) => all.map((m) => (m.localId === localId ? { ...m, uuid, queued } : m)))
  }, [])
  const appeared = useCallback((localId: string) => {
    setMessages((all) => all.filter((m) => m.localId !== localId))
  }, [])
  return useMemo(() => ({ messages, sent, uuidAssigned, appeared }), [messages, sent, uuidAssigned, appeared])
}
