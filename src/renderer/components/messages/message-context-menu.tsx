import { useEffect, useRef, useState } from 'react'
import { Copy, ExternalLink, Reply, Smile, Square, Trash2, Volume2 } from 'lucide-react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuMoreButton,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { appendToSessionDraft, sessionDraftKey, useDraftsStore } from '@renderer/context/drafts-context'
import { openExternalUrl } from '@renderer/lib/open-external'
import { focusSessionComposer } from './composer-focus'
import { ITEM_OR_NESTED, REACTION_HINT_ITEM, REACTION_TARGET, REACTIONS, itemAt, reactionItems, reactionLine, reactionTarget, replyLine, type Reaction } from './reactions'

interface MessageContextMenuProps {
  text: string
  children: React.ReactNode
  onRemove?: () => void
  /** Offered on a reply that can be read aloud: start it, or stop the reading in progress. */
  readAloud?: { active: boolean; onToggle: () => void }
  /** The session whose draft reactions and Reply write to. Without it the menu offers neither. */
  reactSessionId?: string
}

function webLinkAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  const anchor = target.closest('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return null
  return anchor.protocol === 'http:' || anchor.protocol === 'https:' ? anchor.href : null
}

export function MessageContextMenu({ text, children, onRemove, readAloud, reactSessionId }: MessageContextMenuProps) {
  const [linkHref, setLinkHref] = useState<string | null>(null)
  const [reactTarget, setReactTarget] = useState<{ item: Element; text: string } | null>(null)
  // Reply moves to the composer, so the menu must not hand focus back to the message as it closes.
  const replied = useRef(false)

  const handleCopy = async () => {
    try {
      const selection = window.getSelection()?.toString()
      await navigator.clipboard.writeText(selection || text)
    } catch (error) {
      console.error('Failed to copy message:', error)
    }
  }

  return (
    <ContextMenu onOpenChange={(open) => { if (!open) reactTarget?.item.removeAttribute(REACTION_TARGET) }}>
      <ContextMenuTrigger
        asChild
        onContextMenu={(event) => {
          setLinkHref(webLinkAt(event.target))
          const target = reactSessionId ? reactionTarget(event.target) : null
          target?.item.setAttribute(REACTION_TARGET, '')
          setReactTarget(target)
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          if (!replied.current || !reactSessionId) return
          replied.current = false
          event.preventDefault()
          focusSessionComposer(reactSessionId)
        }}
      >
        {reactSessionId && reactTarget && <ReactionItems sessionId={reactSessionId} target={reactTarget.text} onReply={() => { replied.current = true }} />}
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

/** The reactions and Reply on the item the menu was opened on. Each adds a line to the draft and nothing sends. */
function ReactionItems({ sessionId, target, onReply }: { sessionId: string; target: string; onReply: () => void }) {
  const drafts = useDraftsStore()
  const { track } = useAnalyticsTracking()
  const react = (reaction: Reaction) => {
    appendToSessionDraft(drafts, sessionId, reactionLine(reaction, target), { prepend: false })
    track('reply_reaction_added', { emoji: reaction.emoji })
  }
  const reply = () => {
    appendToSessionDraft(drafts, sessionId, replyLine(target), { prepend: false })
    // The append trims its text, so Reply puts back the space the person types after.
    const key = sessionDraftKey(sessionId)
    drafts.update(key, { text: `${drafts.get(key)?.text ?? ''} ` })
    track('reply_item_quoted')
    onReply()
  }
  return (
    <>
      <div role="group" aria-label="React" className="flex gap-0.5 p-0.5">
        {REACTIONS.map((reaction) => (
          <ContextMenuItem
            key={reaction.emoji}
            className="justify-center px-2 text-base leading-none"
            title={reaction.meaning}
            aria-label={`${reaction.emoji} ${reaction.meaning}`}
            onClick={() => react(reaction)}
          >
            {reaction.emoji}
          </ContextMenuItem>
        ))}
      </div>
      <ContextMenuItem onClick={reply}>
        <Reply className="h-4 w-4 mr-2" />
        Reply
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  )
}

/**
 * The way into the menu for people who never right-click: a faint smiley on
 * the item under the pointer, one per reply, moved from item to item. It lives
 * inside the element marked as the reactions root and is drawn only while an
 * item is hovered, so it is never a tab stop with nothing to aim at.
 */
export function ReactionHint() {
  const anchor = useRef<HTMLSpanElement>(null)
  const [at, setAt] = useState<{ index: number; top: number; right: number } | null>(null)
  useEffect(() => {
    const root = anchor.current?.parentElement
    if (!root) return
    // The pointer moving within one item changes nothing, so it is looked up once per item.
    let last: Element | null = null
    const move = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest(`[${REACTION_HINT_ITEM}]`)) return
      const block = event.target.closest(ITEM_OR_NESTED)
      if (block === last) return
      last = block
      const item = itemAt(event.target, root)
      if (!item) return setAt(null)
      const index = reactionItems(root).indexOf(item)
      setAt((prev) => {
        if (prev?.index === index) return prev
        const box = (root.offsetParent ?? root).getBoundingClientRect()
        const rect = item.getBoundingClientRect()
        return { index, top: rect.top - box.top, right: box.right - rect.right }
      })
    }
    const leave = () => {
      last = null
      setAt(null)
    }
    root.addEventListener('mousemove', move)
    root.addEventListener('mouseleave', leave)
    return () => {
      root.removeEventListener('mousemove', move)
      root.removeEventListener('mouseleave', leave)
    }
  }, [])
  return (
    <span ref={anchor} className="contents">
      {at && (
        <ContextMenuMoreButton
          label="React or reply"
          icon={Smile}
          {...{ [REACTION_HINT_ITEM]: at.index }}
          className="absolute z-10 rounded-full border bg-background text-muted-foreground shadow-sm animate-in fade-in hover:text-foreground"
          style={{ top: at.top, right: at.right }}
          data-testid="reaction-hint"
        />
      )}
    </span>
  )
}
