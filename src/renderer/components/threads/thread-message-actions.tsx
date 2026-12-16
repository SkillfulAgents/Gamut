import { ChevronRight, MessageCircle } from 'lucide-react'
import { MessagesCircleIcon } from './messages-circle-icon'
import { useOptionalThread } from '@renderer/context/thread-context'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip'
import { cn } from '@shared/lib/utils/cn'
import type { ApiMessage } from '@shared/lib/types/api'

export function ThreadMessageActions({ message, sessionId }: { message: ApiMessage; sessionId: string }) {
  const model = useOptionalThread()
  // Copied history belongs to the original session and cannot anchor a new thread here.
  if (!model || sessionId !== model.sessionId || message.forked) return null
  const ids = model.byAnchor.get(message.id) ?? []
  const count = ids.length
  if (!count && !model.canReply) return null
  const assistant = message.type === 'assistant'
  const isOpen = model.isOpen && model.parent?.id === message.id
  const unread = ids.reduce((n, id) => {
    const child = model.childFor.get(id)
    return (
      n + (model.summaries.get(id)?.unreadCount ?? 0) + (child ? (model.side.byId.get(child)?.unreadCount ?? 0) : 0)
    )
  }, 0)
  return (
    <div
      className={cn(
        '-mt-1 flex h-6 items-center text-xs',
        !count && 'opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 touch:opacity-100',
      )}
    >
      {count ? (
        <button
          data-testid={assistant ? 'side-chat-count' : 'thread-summary'}
          type="button"
          className={cn(
            'inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-primary transition-colors',
            'hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:outline-none',
            isOpen && 'bg-muted',
          )}
          onClick={() =>
            model.open(
              count === 1 ? { kind: 'chat', parent: message, id: ids[0] } : { kind: 'chooser', parent: message },
            )
          }
        >
          <MessagesCircleIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">
            {count} {count === 1 ? 'thread' : 'threads'}
          </span>
          {!!unread && <span>· {unread} unread</span>}
          <ChevronRight className="size-3 shrink-0" aria-hidden />
        </button>
      ) : (
        <TooltipProvider delayDuration={50}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className={cn(
                  'flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
                  isOpen && 'bg-muted',
                )}
                aria-label="Reply"
                data-testid={assistant ? 'start-side-chat' : 'reply-in-thread'}
                onClick={() => model.start(message)}
              >
                <MessageCircle className="size-3.5" aria-hidden />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Reply</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </div>
  )
}
