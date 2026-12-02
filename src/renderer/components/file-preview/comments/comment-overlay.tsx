import { useRef, useLayoutEffect } from 'react'
import { MessageSquarePlus } from 'lucide-react'
import { CommentBox } from '@renderer/components/comments/comment-box'
import { useFilePreview, type FileCommentContent } from '@renderer/context/file-preview-context'
import { describeAnchor } from './anchor'
import type { CommentAnchor } from './kinds'

interface CommentOverlayProps {
  anchor: CommentAnchor
  /** Where the box opens, in its positioned parent's coordinates. */
  rect: DOMRect
  filePath: string
  agentSlug: string
  onClose: () => void
  /** The editor. Otherwise a "Comment" chip, which calls `onEdit`. */
  autoEdit?: boolean
  /** Start the mic as the editor opens, when voice input is set up. */
  autoListen?: boolean
  /** The "Comment" chip was clicked. */
  onEdit?: () => void
  /** Where an added comment goes, instead of the file's list of comments. */
  onAdd?: (comment: FileCommentContent) => void
}

export function CommentOverlay({ anchor, rect, filePath, agentSlug, onClose, onEdit, onAdd, autoEdit = false, autoListen = false }: CommentOverlayProps) {
  const { addComment } = useFilePreview()

  const overlayRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const overlay = overlayRef.current
    let ancestor = overlay?.parentElement
    while (ancestor && getComputedStyle(ancestor).overflowX === 'visible') ancestor = ancestor.parentElement
    const pane = ancestor
    if (!overlay || !pane) return
    // Keep a draft reachable when it opens near an edge or the user narrows the tray.
    const place = () => {
      overlay.style.marginLeft = ''
      overlay.style.marginTop = ''
      const rect = overlay.getBoundingClientRect()
      const clip = pane.getBoundingClientRect()
      overlay.style.marginLeft = `${Math.max(clip.left - rect.left, Math.min(0, clip.left + pane.clientWidth - 8 - rect.right))}px`
      if (getComputedStyle(pane).overflowY === 'hidden') {
        overlay.style.marginTop = `${Math.max(clip.top - rect.top, Math.min(0, clip.top + pane.clientHeight - 8 - rect.bottom))}px`
      }
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(pane)
    observer.observe(overlay)
    return () => observer.disconnect()
  }, [autoEdit, rect.x, rect.y])

  if (!autoEdit) {
    return (
      <div
        ref={overlayRef}
        data-comment-overlay
        className="absolute z-30"
        style={{ left: rect.x, top: rect.y + 4 }}
      >
        <button
          onClick={onEdit}
          className="flex items-center gap-1 px-2 py-1 text-xs rounded-item bg-primary text-primary-foreground shadow-md hover:bg-primary/90 transition-colors"
        >
          <MessageSquarePlus className="h-3 w-3" />
          Comment
        </button>
      </div>
    )
  }

  return (
    <div
      ref={overlayRef}
      data-comment-overlay
      className="absolute z-30 w-64 max-w-full"
      style={{ left: rect.x, top: rect.y + 4 }}
    >
      <CommentBox
        label={describeAnchor(anchor)}
        autoFocus
        autoListen={autoListen}
        onCancel={onClose}
        onSubmit={(text) => {
          if (onAdd) onAdd({ anchor, text })
          else addComment({ filePath, agentSlug, text, anchor })
          onClose()
        }}
      />
    </div>
  )
}
