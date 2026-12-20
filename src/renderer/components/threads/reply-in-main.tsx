import { Forward } from 'lucide-react'
import { insertComposerChip } from '@renderer/components/messages/markdown-composer-editor'
import { threadChip } from '@renderer/components/messages/thread-chip'

interface ReplyInMainProps {
  threadId: string
  title: string
  /** The chip is in the main message box: the drawer gets out of its way. */
  onShared: () => void
}

/** The session's own message box, beside the drawer this button is in. Null while it cannot be written in. */
function mainComposer(button: HTMLElement) {
  return button.closest('[data-testid="file-preview-container"]')
    ?.querySelector<HTMLElement>('[data-composer-footer] [data-composer-input][contenteditable="true"]') ?? null
}

/**
 * Brings a thread into the main chat: a chip for it at the main message box's
 * caret, focused to write around and send, as a quote goes in.
 */
export function ReplyInMain({ threadId, title, onShared }: ReplyInMainProps) {
  return (
    <button
      type="button"
      className="mx-3 mt-1 flex shrink-0 items-center gap-1.5 self-end rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted"
      data-testid="reply-in-main"
      onClick={(event) => {
        const composer = mainComposer(event.currentTarget)
        if (!composer) return
        // Closed first: the drawer gives up the focus the chip's composer takes.
        onShared()
        insertComposerChip(composer, { kind: threadChip.kind, referent: threadId, label: title })
      }}
    >
      <Forward className="size-3.5" />
      Reply in main
    </button>
  )
}
