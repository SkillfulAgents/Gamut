import { ChevronRight } from 'lucide-react'
import { formatCompactDistance } from '@renderer/components/connections/utils'

interface ConversationRowProps {
  title: string
  /** What is happening in it, quieter than the title: working, waiting on input, unread. */
  context?: string
  lastActivityAt: Date
  onOpen: () => void
  testId: string
}

/** One conversation in a drawer list (threads): what it is, what is happening in it, and when it last moved. */
export function ConversationRow({ title, context, lastActivityAt, onOpen, testId }: ConversationRowProps) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group/row w-full rounded-lg border border-border/60 px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
      data-testid={testId}
    >
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{title}</span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100" aria-hidden />
      </span>
      {context && <span className="mt-0.5 block truncate text-xs text-muted-foreground/80">{context}</span>}
      <span className="mt-2 block text-xs text-muted-foreground">{formatCompactDistance(lastActivityAt)}</span>
    </button>
  )
}
