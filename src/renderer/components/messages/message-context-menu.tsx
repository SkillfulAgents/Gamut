import { useRef, useState } from 'react'
import { Copy, ExternalLink, Square, Trash2, Volume2 } from 'lucide-react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { openExternalUrl } from '@renderer/lib/open-external'
import { copyTextToClipboard } from '@renderer/lib/clipboard'
import { copyMessage, copyMessageSelection, selectedMessageRange, serializeMessageCopy } from './message-clipboard'

interface MessageContextMenuProps {
  /** What Copy puts on the clipboard as plain text when nothing is selected. */
  text: string
  /** The children are `text` rendered, so Copy adds them as rich text. */
  rendersText?: boolean
  children: React.ReactNode
  onRemove?: () => void
  /** Offered on a reply that can be read aloud: start it, or stop the reading in progress. */
  readAloud?: { active: boolean; onToggle: () => void }
}

function webLinkAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  const anchor = target.closest('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return null
  return anchor.protocol === 'http:' || anchor.protocol === 'https:' ? anchor.href : null
}

export function MessageContextMenu({ text, rendersText, children, onRemove, readAloud }: MessageContextMenuProps) {
  const trigger = useRef<HTMLSpanElement>(null)
  const menuRange = useRef<Range | null>()
  const [linkHref, setLinkHref] = useState<string | null>(null)

  const handleCopy = async () => {
    try {
      const selection = menuRange.current ?? null
      const copy = trigger.current && (selection || rendersText) ? serializeMessageCopy(trigger.current, selection, text) : null
      if (copy) await copyMessage(copy)
      else await copyTextToClipboard(selection?.toString() || text)
    } catch (error) {
      console.error('Failed to copy message:', error)
    }
  }

  return (
    <ContextMenu onOpenChange={open => { if (!open) menuRange.current = undefined }}>
      <ContextMenuTrigger
        ref={trigger}
        asChild
        onCopy={copyMessageSelection}
        onMouseDown={event => {
          // WebKit auto-selects a word on right-click. Snapshot the user's
          // own selection before that happens or the menu takes focus.
          if (event.button === 2 || event.ctrlKey) menuRange.current = selectedMessageRange(event.currentTarget)
        }}
        onContextMenu={event => {
          // A keyboard-opened menu has no preceding mouse event.
          if (menuRange.current === undefined) menuRange.current = selectedMessageRange(event.currentTarget)
          setLinkHref(webLinkAt(event.target))
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent onCloseAutoFocus={event => {
        // The user may already have pasted and moved focus to a new chip
        // while the menu was closing. Don't pull focus back to the old one.
        if (document.activeElement !== document.body) event.preventDefault()
      }}>
        {linkHref && (
          <ContextMenuItem onClick={() => void openExternalUrl(linkHref)} data-testid="context-open-link">
            <ExternalLink className="h-4 w-4 mr-2" />
            Open link in new tab
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={handleCopy}>
          <Copy className="h-4 w-4 mr-2" />
          Copy
        </ContextMenuItem>
        {readAloud && (
          <ContextMenuItem onClick={readAloud.onToggle} data-testid="context-read-aloud">
            {readAloud.active ? <Square className="h-4 w-4 mr-2 fill-current" /> : <Volume2 className="h-4 w-4 mr-2" />}
            {readAloud.active ? 'Stop reading' : 'Read aloud'}
          </ContextMenuItem>
        )}
        {onRemove && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              className="text-destructive focus:bg-destructive/10 focus:text-destructive"
              onClick={onRemove}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Remove from history
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}
