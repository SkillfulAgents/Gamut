import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowUpRight, CornerDownLeft, Maximize2, MessageCircle, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@shared/lib/utils/cn'
import { plainUserTags } from '@shared/lib/utils/mentions'
import type { SideChatSummary } from '@shared/lib/side-chats/side-chat-schema'
import { formatSideChatForMain, type SideChatTurn } from '@shared/lib/side-chats/side-chat-share'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { pickRuntimeOptions } from '@shared/lib/container/runtime-options'
import { personColorOf } from '@shared/lib/person-color'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { MessageList } from '@renderer/components/messages/message-list'
import { MessageInput } from '@renderer/components/messages/message-input'
import { fillSessionComposer } from '@renderer/components/messages/composer-focus'
import type { PendingMessage } from '@renderer/components/messages/pending-message'
import { HeaderIconButton, HEADER_TOOLTIP_DELAY_MS } from '@renderer/components/threads/thread-tray-content'
import type { TrayPanelProps } from '@renderer/components/tray/tray-resident'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ConversationRow } from '@renderer/components/tray/conversation-row'
import { useRequiredTray, WithoutSessionTray } from '@renderer/context/session-tray-context'
import { useUser } from '@renderer/context/user-context'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { useMessages } from '@renderer/hooks/use-messages'
import { useSession, useUpdateSessionName } from '@renderer/hooks/use-sessions'
import { sideChatsQueryKey, useSideChats, useStartSideChat } from '@renderer/hooks/use-side-chats'
import { SIDE_CHATS_TAB_KEY, sideChatNameFrom, UNNAMED_SIDE_CHAT, type SideChatTarget } from './side-chat-tab'

/**
 * The page reaches its transcript up under a floating header through
 * --header-overlap (globals.css); a transcript in the drawer has no header
 * above it, so it reaches nowhere.
 */
const NO_HEADER_OVERLAP = { '--header-overlap': '0px' } as CSSProperties

/**
 * The side chats tab: one conversation with the agent, the conversations on
 * one answer, or every one in the session. A side chat is a fork of the
 * session up to the end of the answer it was started from; it shows only
 * what was said in it, under that answer.
 */
export function SideChatsPanel({ agentSlug, sessionId, target, openDetail }: TrayPanelProps<SideChatTarget>) {
  const { sideChats } = useSideChats(agentSlug, sessionId)
  if (target && 'chatId' in target) {
    const chat = sideChats.find((entry) => entry.id === target.chatId)
    return (
      <SideChat
        key={target.chatId}
        chatId={target.chatId}
        chat={chat}
        agentSlug={agentSlug}
        sessionId={sessionId}
        onBack={() => openDetail(chat ? backFrom(chat, sideChats) : null)}
        openDetail={openDetail}
      />
    )
  }
  return <SideChatList messageId={target?.messageId ?? null} chats={sideChats} agentSlug={agentSlug} sessionId={sessionId} openDetail={openDetail} />
}

/** Back from a chat goes to the chats on its answer when there are several, else to every chat. */
function backFrom(chat: SideChatSummary, all: readonly SideChatSummary[]): SideChatTarget {
  return all.filter((entry) => entry.anchorMessageId === chat.anchorMessageId).length > 1 ? { messageId: chat.anchorMessageId } : null
}

function SideChatList({ messageId, chats, agentSlug, sessionId, openDetail }: {
  messageId: string | null
  chats: readonly SideChatSummary[]
  agentSlug: string
  sessionId: string
  openDetail: (target: SideChatTarget) => void
}) {
  const shown = messageId ? chats.filter((chat) => chat.anchorMessageId === messageId) : chats
  const newest = [...shown].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
  const answers = useAnswerTexts(agentSlug, sessionId)
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="side-chat-list">
      {/* The tab names the list; the chats on one answer only need a way back to all of them. */}
      {messageId && <PanelHeader back={() => openDetail(null)} title={null} />}
      <div className={cn('min-h-0 flex-1 overflow-y-auto px-3 pb-3', !messageId && 'pt-3')}>
        {messageId && (
          <SourceAnswer agentSlug={agentSlug} sessionId={sessionId} messageId={messageId} text={answers.get(messageId)} openDetail={openDetail} />
        )}
        {newest.length === 0 ? (
          <p className="px-1 py-6 text-center text-sm text-muted-foreground">
            No side chats yet. Hover an answer and choose Start side chat.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {newest.map((chat) => (
              <li key={chat.id}>
                <SideChatRow chat={chat} answer={messageId ? undefined : answers.get(chat.anchorMessageId)} onOpen={() => openDetail({ chatId: chat.id })} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function SideChatRow({ chat, answer, onOpen }: { chat: SideChatSummary; answer?: string; onOpen: () => void }) {
  return (
    <ConversationRow
      title={chat.name}
      context={answer ? `On “${answer}”` : undefined}
      preview={chat.preview}
      people={chat.participants}
      replyCount={chat.replyCount}
      lastActivityAt={new Date(chat.lastActivityAt)}
      onOpen={onOpen}
      testId="side-chat-row"
    />
  )
}

function SideChat({ chatId, chat, agentSlug, sessionId, onBack, openDetail }: {
  chatId: string
  chat: SideChatSummary | undefined
  agentSlug: string
  sessionId: string
  onBack: () => void
  openDetail: (target: SideChatTarget) => void
}) {
  const tray = useRequiredTray()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: session } = useSession(chatId, agentSlug)
  const { user, canUseAgent } = useUser()
  const canSend = canUseAgent(agentSlug)
  const rename = useUpdateSessionName()
  const answers = useAnswerTexts(agentSlug, sessionId)
  // Subscribes to the side chat's own stream, so the agent's replies arrive here as they would on its page.
  const { isActive } = useMessageStream(chatId, agentSlug, ['isActive'])
  const name = session?.name ?? chat?.name ?? UNNAMED_SIDE_CHAT
  const anchor = chat?.anchorMessageId

  const refreshList = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: sideChatsQueryKey(agentSlug, sessionId) })
  }, [queryClient, agentSlug, sessionId])
  // A finished turn is a new reply: the list and the count under the answer say so.
  const wasActive = useRef(isActive)
  useEffect(() => {
    if (wasActive.current && !isActive) refreshList()
    wasActive.current = isActive
  }, [isActive, refreshList])
  const saveName = useCallback((next: string) => {
    const trimmed = next.trim()
    if (!trimmed || trimmed === name) return
    rename.mutate({ sessionId: chatId, agentSlug, name: trimmed }, { onSuccess: refreshList })
  }, [rename, chatId, agentSlug, name, refreshList])

  // The first message names an unnamed side chat, as the Fyze study's titles read.
  const pending = useOwnPendingMessages((text) => {
    if (name === UNNAMED_SIDE_CHAT) saveName(sideChatNameFrom(plainUserTags(text)))
    refreshList()
  })

  const { data: chatMessages } = useMessages(chatId, agentSlug)
  const replyInMain = () => {
    const turns = (chatMessages ?? []).flatMap((item): SideChatTurn[] => {
      if (item.forked || (item.type !== 'user' && item.type !== 'assistant') || !('content' in item) || typeof item.content !== 'object') return []
      const text = item.type === 'user' ? plainUserTags(parseUserMessageParts(item.content.text).text) : item.content.text
      if (!text.trim()) return []
      return [{ name: item.type === 'user' ? item.sender?.name ?? user?.name ?? 'Someone' : null, text }]
    })
    if (turns.length === 0) {
      toast.message('Nothing has been said in this side chat yet.')
      return
    }
    // After anything already typed, to edit and send from there: nothing reaches the main agent until it is sent.
    if (!fillSessionComposer(sessionId, formatSideChatForMain(anchor ? answers.get(anchor) : undefined, turns))) {
      toast.error('Open the session to reply in the main chat.')
    }
  }
  const openFull = () => {
    tray.close(SIDE_CHATS_TAB_KEY)
    void navigate({ to: '/agents/$slug/sessions/$sessionId', params: { slug: agentSlug, sessionId: chatId } })
  }

  return (
    <div className="flex h-full min-h-0 flex-col" style={NO_HEADER_OVERLAP} data-testid="side-chat">
      <PanelHeader
        back={onBack}
        title={<EditableTitle name={name} canEdit={canSend} onSave={saveName} />}
        actions={(
          <>
            {canSend && <HeaderIconButton icon={<CornerDownLeft />} label="Reply in main" tooltip="Reply in main: put this side chat in your main draft" onClick={replyInMain} testId="side-chat-reply-in-main" />}
            <HeaderIconButton icon={<Maximize2 />} label="Open as full session" onClick={openFull} testId="side-chat-open-full" />
          </>
        )}
      />
      {anchor && (
        <div className="shrink-0 px-3">
          <SourceAnswer agentSlug={agentSlug} sessionId={sessionId} messageId={anchor} text={answers.get(anchor)} openDetail={openDetail} />
        </div>
      )}
      {/* Its messages are its own: no drawer of the source's to open threads or files in. */}
      <WithoutSessionTray>
        <div className="flex min-h-0 flex-1 flex-col" data-testid="side-chat-transcript">
          <MessageList
            sessionId={chatId}
            agentSlug={agentSlug}
            pendingUserMessages={pending.messages}
            onPendingMessageAppeared={pending.appeared}
            readOnly={!canSend}
            hideForkedHistory
          />
        </div>
        {canSend && (
          <div className="shrink-0 px-2 pb-2">
            <MessageInput
              sessionId={chatId}
              agentSlug={agentSlug}
              onMessageSent={pending.sent}
              onMessageUuidAssigned={pending.uuidAssigned}
              onMessageFailed={pending.appeared}
              initialRuntimeOptions={session ? pickRuntimeOptions(session) : undefined}
            />
          </div>
        )}
      </WithoutSessionTray>
    </div>
  )
}

function PanelHeader({ back, title, actions }: { back?: () => void; title: ReactNode; actions?: ReactNode }) {
  return (
    <TooltipProvider delayDuration={HEADER_TOOLTIP_DELAY_MS}>
      <div className="flex shrink-0 select-none items-center gap-1 px-2 py-2">
        {back && <HeaderIconButton icon={<ArrowLeft />} label="Back" onClick={back} testId="side-chat-back" />}
        <div className={cn('flex min-w-0 flex-1 items-center', !back && 'pl-2')}>{title}</div>
        {actions && <div className="flex items-center gap-0.5">{actions}</div>}
      </div>
    </TooltipProvider>
  )
}

function EditableTitle({ name, canEdit, onSave }: { name: string; canEdit: boolean; onSave: (name: string) => void }) {
  const [editing, setEditing] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  if (editing) {
    return (
      <input
        ref={inputRef}
        defaultValue={name}
        autoFocus
        onFocus={(event) => event.currentTarget.select()}
        onBlur={(event) => { onSave(event.currentTarget.value); setEditing(false) }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') setEditing(false)
        }}
        className="h-7 min-w-0 flex-1 rounded-md bg-muted px-2 text-sm font-medium text-foreground outline-none"
        aria-label="Side chat name"
        data-testid="side-chat-name-input"
      />
    )
  }
  return (
    <span className="group/title flex min-w-0 items-center gap-1">
      <span className="truncate text-sm font-medium text-foreground" data-testid="side-chat-name">{name}</span>
      {canEdit && (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="shrink-0 rounded p-1 text-muted-foreground opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100"
          aria-label="Rename side chat"
        >
          <Pencil className="h-3 w-3" />
        </button>
      )}
    </span>
  )
}

/** The answer a side chat came from, quoted above it, with a way back to it and a way to start another. */
function SourceAnswer({ agentSlug, sessionId, messageId, text, openDetail }: {
  agentSlug: string
  sessionId: string
  messageId: string
  text: string | undefined
  openDetail: (target: SideChatTarget) => void
}) {
  const start = useStartSideChat()
  const canSend = useUser().canUseAgent(agentSlug)
  const showInMain = () => {
    document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  return (
    <div className="mb-3 border-b border-border/50 pb-3" data-testid="side-chat-source">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 line-clamp-3 text-sm text-muted-foreground">{text ?? 'An earlier answer'}</p>
        <button type="button" onClick={showInMain} className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground" aria-label="Show this answer in the main chat">
          <ArrowUpRight className="h-3.5 w-3.5" />
        </button>
      </div>
      {canSend && (
        <button
          type="button"
          onClick={() => start.mutate({ agentSlug, sessionId, messageId }, {
            onSuccess: (chat) => openDetail({ chatId: chat.id }),
            onError: (error) => toast.error(error.message),
          })}
          disabled={start.isPending}
          className="mt-2 inline-flex items-center gap-1.5 rounded-md text-xs text-primary hover:underline disabled:opacity-60"
          data-testid="side-chat-new-from-answer"
        >
          <MessageCircle className="h-3.5 w-3.5" aria-hidden />
          New side chat from this answer
        </button>
      )}
    </div>
  )
}

/** The text of the session's agent answers, plain, by message id: what a side chat quotes. */
function useAnswerTexts(agentSlug: string, sessionId: string): Map<string, string> {
  const { data: messages } = useMessages(sessionId, agentSlug)
  return useMemo(() => {
    const texts = new Map<string, string>()
    for (const message of messages ?? []) {
      if (message.type !== 'assistant' || !('content' in message) || typeof message.content !== 'object') continue
      const text = message.content.text.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim()
      if (text) texts.set(message.id, text)
    }
    return texts
  }, [messages])
}

/**
 * The optimistic copies of what was sent from this panel. The agent shell's
 * store follows the session in the address bar, which here is the source.
 */
function useOwnPendingMessages(onSent?: (text: string) => void) {
  const { user, isAuthMode } = useUser()
  const [messages, setMessages] = useState<PendingMessage[]>([])
  const sentRef = useRef(onSent)
  sentRef.current = onSent
  const sent = useCallback((text: string, localId: string, queued: boolean) => {
    const sender = isAuthMode && user
      ? { id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) }
      : undefined
    setMessages(all => [...all, { localId, text, sentAt: Date.now(), queued, sender }])
    sentRef.current?.(text)
  }, [isAuthMode, user])
  const uuidAssigned = useCallback((localId: string, uuid: string, queued: boolean) => {
    setMessages(all => all.map(m => m.localId === localId ? { ...m, uuid, queued } : m))
  }, [])
  const appeared = useCallback((localId: string) => {
    setMessages(all => all.filter(m => m.localId !== localId))
  }, [])
  return useMemo(() => ({ messages, sent, uuidAssigned, appeared }), [messages, sent, uuidAssigned, appeared])
}
