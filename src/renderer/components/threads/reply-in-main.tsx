import { Forward } from 'lucide-react'
import { threadChip } from '@renderer/components/messages/thread-chip'
import { appendToSessionDraft, useDraftsStore } from '@renderer/context/drafts-context'
import { formatChipMarker } from '@renderer/lib/chip-marker'

interface ReplyInMainProps {
  /** The session the thread belongs to: its message box gets the chip. */
  sessionId: string
  threadId: string
  title: string
  /** The chip is in the main message box: the drawer gets out of its way. */
  onShared: () => void
}

/** Brings a thread into the main chat: a chip for it in the main message box, to write around and send. */
export function ReplyInMain({ sessionId, threadId, title, onShared }: ReplyInMainProps) {
  const drafts = useDraftsStore()
  return (
    <button
      type="button"
      className="mx-3 mt-1 flex shrink-0 items-center gap-1.5 self-end rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted"
      data-testid="reply-in-main"
      onClick={() => {
        appendToSessionDraft(drafts, sessionId, formatChipMarker({ kind: threadChip.kind, referent: threadId, label: title }), { prepend: false })
        onShared()
      }}
    >
      <Forward className="size-3.5" />
      Reply in main
    </button>
  )
}
