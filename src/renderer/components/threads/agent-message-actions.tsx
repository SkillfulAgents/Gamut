import { IconAction } from './user-message-actions'
import { TooltipProvider } from '../ui/tooltip'
import { ChevronRight, MessageCircle } from 'lucide-react'
import { MessagesCircleIcon } from './messages-circle-icon'
import type { ApiMessage } from '@shared/lib/types/api'
import { useOptionalThread } from '@renderer/context/thread-context'
import { cn } from '@shared/lib/utils/cn'

export function AgentMessageActions({ message, sessionId }: { message: ApiMessage; sessionId: string }) {
  const model = useOptionalThread()
  if (!model || sessionId !== model.sessionId) return null
  const chats = model.chats.filter((chat) => chat.parent.id === message.id)
  const agentName = model.agentName || 'the agent'
  const count = chats.length
  const isOpen = model.isOpen && model.parent?.id === message.id
  if (!count && !model.canReply) return null
  return (
    <div
      data-opens-thread=""
      className={cn(
        '-mt-1 flex h-6 items-center text-xs',
        !count && 'opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 touch:opacity-100',
      )}
    >
      {count > 0 && (
        <button
          data-testid="side-chat-count"
          type="button"
          className={cn(
            'inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-primary transition-colors',
            'hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:outline-none',
            isOpen && 'bg-muted',
          )}
          onClick={() =>
            model.open(
              count === 1 ? { kind: 'chat', parent: message, id: chats[0].id } : { kind: 'chooser', parent: message },
            )
          }
        >
          <MessagesCircleIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{count} {count === 1 ? 'thread' : 'threads'} with {agentName}</span>
          <ChevronRight className="size-3 shrink-0" aria-hidden />
        </button>
      )}
      {!count && model.canReply && (
        <TooltipProvider delayDuration={50}>
          <IconAction
            label={`Reply to ${agentName} in thread`}
            testId="start-side-chat"
            opensThread
            onClick={() => model.open({ kind: 'new', parent: message })}
          >
            <MessageCircle className="size-3.5" aria-hidden />
          </IconAction>
        </TooltipProvider>
      )}
    </div>
  )
}
