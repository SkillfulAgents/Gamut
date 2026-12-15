import { ChevronRight, Loader2, MessageCircle } from 'lucide-react'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { IconAction, ICON_TOOLTIP_DELAY_MS } from '@renderer/components/threads/user-message-actions'
import { MessagesCircleIcon } from './messages-circle-icon'
import { toast } from 'sonner'
import { cn } from '@shared/lib/utils/cn'
import type { ApiMessage } from '@shared/lib/types/api'
import { useSessionTray, useTrayState } from '@renderer/context/session-tray-context'
import { useUser } from '@renderer/context/user-context'
import type { SessionTray } from '@renderer/components/tray/session-tray'
import { useSideChats, useStartSideChat } from '@renderer/hooks/use-side-chats'
import { SIDE_CHATS_TAB_KEY } from './side-chat-tab'

interface AnswerSideChatsProps {
  message: ApiMessage
  agentSlug: string
  sessionId: string
}

/**
 * Under an agent's answer: "Start side chat" on hover, or once it has some,
 * how many and "New side chat", always shown. One chat opens directly;
 * several open the list of them on this answer. The main session goes on as
 * it was: a side chat is a fork beside it.
 */
export function AnswerSideChats(props: AnswerSideChatsProps) {
  // An embedded transcript (a side chat itself) has no drawer of its own to open one in.
  const tray = useSessionTray()
  return tray ? <Row tray={tray} {...props} /> : null
}

function Row({ tray, message, agentSlug, sessionId }: AnswerSideChatsProps & { tray: SessionTray }) {
  const chats = useSideChats(agentSlug, sessionId).sideChats.filter((chat) => chat.anchorMessageId === message.id)
  const canUse = useUser().canUseAgent(agentSlug)
  const start = useStartSideChat()
  const { selected, hidden } = useTrayState(tray)
  const drawerOnIt = !hidden && selected === SIDE_CHATS_TAB_KEY
  const openChat = (chatId: string) => tray.openUtility('side-chats', { chatId })
  const newChat = () => start.mutate({ agentSlug, sessionId, messageId: message.id }, {
    onSuccess: (chat) => openChat(chat.id),
    onError: (error) => toast.error(error.message),
  })
  const newChatButton = (
    <TooltipProvider delayDuration={ICON_TOOLTIP_DELAY_MS}>
      <IconAction
        label={chats.length > 0 ? 'New side chat' : 'Start side chat'}
        onClick={newChat}
        disabled={start.isPending}
        testId={chats.length > 0 ? 'new-side-chat' : 'start-side-chat'}
        opensThread
      >
        {start.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <MessageCircle className="h-3.5 w-3.5" aria-hidden />}
      </IconAction>
    </TooltipProvider>
  )

  if (chats.length === 0) {
    if (!canUse) return null
    return (
      // Room is kept so hovering does not move the transcript; it shows on hover or focus.
      <div className={cn('-mt-1 flex h-6 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover/message:opacity-100', start.isPending && 'opacity-100')}>
        {newChatButton}
      </div>
    )
  }

  const count = `${chats.length} side ${chats.length === 1 ? 'chat' : 'chats'}`
  return (
    <div className="-mt-1 flex h-6 items-center gap-0.5 text-xs text-muted-foreground" data-testid="answer-side-chats">
      <RowButton
        onClick={() => chats.length === 1 ? openChat(chats[0].id) : tray.openUtility('side-chats', { messageId: message.id })}
        active={drawerOnIt}
        testId="side-chat-count"
        className="text-primary"
      >
        <MessagesCircleIcon className="h-3.5 w-3.5" aria-hidden />
        {count}
        <ChevronRight className="h-3 w-3" aria-hidden />
      </RowButton>
      {canUse && newChatButton}
    </div>
  )
}

function RowButton({ onClick, disabled, active, testId, className, children }: {
  onClick: () => void
  disabled?: boolean
  active?: boolean
  testId: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:outline-none disabled:opacity-60',
        active && 'bg-muted',
        className,
      )}
      data-testid={testId}
      data-opens-thread=""
    >
      {children}
    </button>
  )
}
