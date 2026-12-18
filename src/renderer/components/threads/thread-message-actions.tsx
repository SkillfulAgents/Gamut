import { ChevronRight, MessageCircle } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import type { ApiMessage } from '@shared/lib/types/api'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useThreads } from '@renderer/context/thread-context'
import { MessagesCircleIcon } from './messages-circle-icon'

/**
 * Under a message of the main chat: how many threads are on it, and Reply to
 * start one. Nothing where there is no thread context: inside a thread's own
 * drawer, a read-only mirror, an embedded transcript.
 */
export function ThreadMessageActions({ message }: { message: ApiMessage }) {
  const threads = useThreads()
  if (!threads) return null
  const onMessage = threads.threadsByAnchor.get(message.id) ?? []
  const count = onMessage.length
  if (!count && !threads.canReply) return null
  return (
    // A message with threads gets a row for its badge. One without takes no
    // space: Reply floats in the gap under it, so the main chat is laid out
    // exactly as it is without threads. Touch screens have no hover, so there
    // the row is kept and Reply always shows.
    <div
      className={cn(
        'flex h-6 items-center gap-1 text-xs',
        // Tucked under the text: an answer's column ends lower than its last line, a person's bubble does not.
        count > 0
          ? (message.type === 'user' ? '-mt-1' : '-mt-4')
          : ['absolute top-full touch:static', message.type === 'user' ? 'right-0 mt-1 touch:-mt-1' : 'left-0 -mt-2 touch:-mt-4'],
      )}
    >
      {count > 0 && (
        <button
          type="button"
          data-testid="thread-summary"
          className="inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-primary transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:outline-none"
          onClick={() => (count === 1 ? threads.openThread(onMessage[0].id) : threads.openThreadList(message.id))}
        >
          <MessagesCircleIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{count} {count === 1 ? 'thread' : 'threads'}</span>
          {onMessage.some((thread) => thread.hasUnread) && <span data-testid="thread-unread">· unread</span>}
          <ChevronRight className="size-3 shrink-0" aria-hidden />
        </button>
      )}
      {threads.canReply && (
        <TooltipProvider delayDuration={50}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                data-testid="reply-in-thread"
                aria-label="Reply"
                className={cn(
                  'flex size-6 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  'opacity-0 focus-visible:opacity-100 group-hover/message:opacity-100 group-focus-within/message:opacity-100 touch:opacity-100',
                )}
                onClick={() => threads.startThread(message)}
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
