import { Forward } from 'lucide-react'
import { toast } from 'sonner'
import { formatChipMarker } from '@renderer/lib/chip-marker'
import { threadChip } from '@renderer/lib/thread-reference'
import { fillSessionComposer } from '../messages/composer-focus'

interface ReplyInMainProps {
  sessionId: string
  discussionId: string
  title: string
  onShared: () => void
}

export function ReplyInMain({ sessionId, discussionId, title, onShared }: ReplyInMainProps) {
  function attach() {
    const chip = threadChip({ version: 2, discussionId }, title.slice(0, 200))
    if (fillSessionComposer(sessionId, formatChipMarker(chip) + '\n\n')) onShared()
    else toast.error('Open the main composer to attach this thread.')
  }
  return (
    <button
      className="mx-3 mt-1 flex shrink-0 items-center gap-1.5 self-end rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted"
      type="button"
      onClick={attach}
      data-testid="thread-share-with-agent"
    >
      <Forward className="size-3.5" />
      Reply in main
    </button>
  )
}
