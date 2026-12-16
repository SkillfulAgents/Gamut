import { ChevronRight } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { UserAvatarStack } from '@renderer/components/ui/user-avatar-stack'
import { formatCompactDistance } from '@renderer/components/connections/utils'

interface ConversationRowProps {
  title: string
  /** What it hangs off, quieter than the title: the answer or message it is on. */
  context?: string
  /** The latest thing said in it. */
  preview?: ReactNode
  people: ComponentProps<typeof UserAvatarStack>['users']
  replyCount: number
  lastActivityAt: Date
  onOpen: () => void
  testId: string
}

/** One conversation in a drawer list (side chats, threads): what it is, the latest of it, who and how much. */
export function ConversationRow({ title, context, preview, people, replyCount, lastActivityAt, onOpen, testId }: ConversationRowProps) {
  const replies = `${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}`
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
      {preview && <span className="mt-1 line-clamp-2 text-xs text-muted-foreground">{preview}</span>}
      <span className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        {people.length > 0 && <UserAvatarStack users={people} maxFaces={3} count={people.length} size="sm" />}
        <span>{replies} · {formatCompactDistance(lastActivityAt)}</span>
      </span>
    </button>
  )
}
