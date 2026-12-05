import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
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
import { selectionIn } from '@renderer/components/file-preview/comments/use-comment-box'
import { focusSessionComposer } from './composer-focus'
import { ITEM_OR_NESTED, REACTION_HINT_ITEM, REACTION_TARGET, REACTIONS, itemAt, reactionItems, reactionLine, reactionTarget, replyLine, REACTIONS_ROOT, type Reaction } from './reactions'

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

/** Adds a reaction or a Reply line about `text` to the session's draft. Nothing sends. */
function useReactionActions(sessionId: string, from: 'menu' | 'selection') {
  const drafts = useDraftsStore()
  const { track } = useAnalyticsTracking()
  return {
    react: (reaction: Reaction, text: string) => {
      appendToSessionDraft(drafts, sessionId, reactionLine(reaction, text), { prepend: false })
      track('reply_reaction_added', { emoji: reaction.emoji, from })
    },
    reply: (text: string) => {
      appendToSessionDraft(drafts, sessionId, replyLine(text), { prepend: false })
      // The append trims its text, so Reply puts back the space the person types after.
      const key = sessionDraftKey(sessionId)
      drafts.update(key, { text: `${drafts.get(key)?.text ?? ''} ` })
      track('reply_item_quoted', { from })
    },
  }
}

/** The reactions and Reply on the item the menu was opened on. */
function ReactionItems({ sessionId, target, onReply }: { sessionId: string; target: string; onReply: () => void }) {
  const { react, reply } = useReactionActions(sessionId, 'menu')
  return (
    <>
      <div role="group" aria-label="React" className="flex gap-0.5 p-0.5">
        {REACTIONS.map((reaction) => (
          <ContextMenuItem
            key={reaction.emoji}
            className="justify-center px-2 text-base leading-none"
            title={reaction.meaning}
            aria-label={`${reaction.emoji} ${reaction.meaning}`}
            onClick={() => react(reaction, target)}
          >
            {reaction.emoji}
          </ContextMenuItem>
        ))}
      </div>
      <ContextMenuItem onClick={() => { reply(target); onReply() }}>
        <Reply className="h-4 w-4 mr-2" />
        Reply
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  )
}

const SELECTION_BAR = 'data-reaction-selection'
const SELECTION_BUTTON = 'flex items-center rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent'

/** The selected text inside one reply's reactions root, with the box of its last line. */
function replySelection(root: Element): { text: string; start: DOMRect; end: DOMRect } | null {
  if (!(root instanceof HTMLElement)) return null
  const selected = selectionIn(root)
  if (!selected) return null
  const rects = selected.range.getClientRects()
  const end = rects[rects.length - 1]
  return end ? { text: selected.text.replace(/\s+/g, ' ').trim(), start: rects[0], end } : null
}

/**
 * Selecting text in a reply brings up its reactions and Reply at the end of
 * the selection, as selecting text in a file preview brings up Comment. One
 * bar serves the whole list and draws inside the reply that holds the
 * selection. A pick quotes the selection. The bar takes no focus, so the
 * selection stays copyable; a press elsewhere, Escape, or a changed selection
 * closes it.
 */
export function ReactionSelectionBar({ sessionId, bottomInset = 0 }: { sessionId: string; bottomInset?: number }) {
  const [at, setAt] = useState<{ root: Element; host: Element; text: string; top: number; above: number; left: number } | null>(null)
  const bar = useRef<HTMLSpanElement>(null)
  // Marks this list, so the bar takes selections in its own replies only.
  const mount = useRef<HTMLSpanElement>(null)
  const open = useRef(at)
  open.current = at
  const { react, reply } = useReactionActions(sessionId, 'selection')
  useEffect(() => {
    let pressed: Element | null = null
    let frame = 0
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(`[${SELECTION_BAR}]`)) return
      // As in the file preview: only a press that can start a selection arms the bar.
      const root = event.button === 0 && target && !target.closest('button, a:not([draggable="false"])')
        && getComputedStyle(target).userSelect !== 'none' ? target.closest(`[${REACTIONS_ROOT}]`) : null
      pressed = root && mount.current?.parentElement?.contains(root) ? root : null
      setAt(null)
    }
    // After the browser settles the selection, so a click that clears it reads as cleared.
    const onMouseUp = () => {
      const root = pressed
      if (!root) return
      frame = requestAnimationFrame(() => {
        const selected = replySelection(root)
        // The reply's positioned box, as the hint uses.
        const host = (root instanceof HTMLElement && root.offsetParent) || root
        if (!selected) return
        const box = host.getBoundingClientRect()
        setAt({ root, host, text: selected.text, top: selected.end.bottom - box.top + 6, above: selected.start.top - box.top - 6, left: selected.end.right - box.left })
      })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAt(null)
    }
    const onSelectionChange = () => {
      const current = open.current
      if (current && replySelection(current.root)?.text !== current.text) setAt(null)
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('keydown', onKeyDown)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [])
  // Kept inside the transcript's visible part, as the file preview keeps its Comment chip: within its
  // width, and above the selection when below would reach under the composer that overlays the transcript.
  useLayoutEffect(() => {
    const el = bar.current
    let pane = el?.parentElement
    while (pane && getComputedStyle(pane).overflowX === 'visible') pane = pane.parentElement
    if (!el || !pane || !at) return
    const rect = el.getBoundingClientRect()
    const clip = pane.getBoundingClientRect()
    el.style.marginLeft = `${Math.max(clip.left + 8 - rect.left, Math.min(0, clip.right - 8 - rect.right))}px`
    if (rect.bottom > clip.bottom - bottomInset - 8) el.style.top = `${at.above - rect.height}px`
  }, [at, bottomInset])
  const anchor = <span ref={mount} hidden />
  if (!at) return anchor
  const done = () => {
    window.getSelection()?.removeAllRanges()
    setAt(null)
  }
  return <>{anchor}{createPortal(
    <span
      ref={bar}
      {...{ [SELECTION_BAR]: '' }}
      role="toolbar"
      aria-label="React to selection"
      className="absolute z-20 flex -translate-x-1/2 flex-col rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in [--tw-enter-translate-x:-50%]"
      style={{ top: at.top, left: at.left }}
      // A press on the bar must not clear the selection it quotes.
      onMouseDown={(event) => event.preventDefault()}
    >
      <span className="flex gap-0.5 p-0.5">
        {REACTIONS.map((reaction) => (
          <button
            key={reaction.emoji}
            type="button"
            className={`${SELECTION_BUTTON} justify-center text-base leading-none`}
            title={reaction.meaning}
            aria-label={`${reaction.emoji} ${reaction.meaning}`}
            onClick={() => { react(reaction, at.text); done() }}
          >
            {reaction.emoji}
          </button>
        ))}
      </span>
      <button
        type="button"
        className={SELECTION_BUTTON}
        onClick={() => {
          reply(at.text)
          done()
          queueMicrotask(() => focusSessionComposer(sessionId))
        }}
      >
        <Reply className="h-4 w-4 mr-2" />
        Reply
      </button>
    </span>,
    at.host,
  )}</>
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
