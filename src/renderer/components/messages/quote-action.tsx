import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { resolveRouteAgentId, type ApiAgent } from '@renderer/hooks/use-agents'
import { Quote } from 'lucide-react'
import { citationSchema, type Citation } from '@shared/lib/utils/citations'
import { captureExcerpt, citationChipFor } from './citation'
import { isSourceJump } from './citation-selection'
import { insertComposerChip } from './markdown-composer-editor'

export function QuoteAction({ footer }: { footer: RefObject<HTMLDivElement> }) {
  const queryClient = useQueryClient()
  const [action, setAction] = useState<{ quote: Citation; x: number; y: number } | null>(null)

  useEffect(() => {
    const column = footer.current?.parentElement
    if (!column) return
    function clear() { setAction(null) }
    function update() {
      clear()
      const selection = window.getSelection()
      if (!selection?.rangeCount || selection.isCollapsed) return
      const range = selection.getRangeAt(0)
      if (isSourceJump(range)) return
      const node = range.commonAncestorContainer
      const root = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-quote-source]')
      if (!root || !column?.contains(root) || !composer(footer)?.getClientRects().length) return
      const { agent, session, quoteSource } = root.dataset
      if (!agent || !session || !quoteSource) return
      const selected = range.toString()
      if (!selected.trim()) return
      const prefix = document.createRange()
      prefix.selectNodeContents(root)
      prefix.setEnd(range.startContainer, range.startOffset)
      const start = prefix.toString().length
      const agents = queryClient.getQueryData<ApiAgent[]>(['agents'])
      const id = resolveRouteAgentId(agent, agents)
      const agentName = agents?.find(item => item.slug === id)?.name
      const quote = citationSchema.safeParse(captureExcerpt(
        { agentSlug: agent, agentName, sessionId: session, messageId: quoteSource },
        root.textContent ?? '', start, start + selected.length,
      ))
      if (!quote.success) return
      const rect = range.getBoundingClientRect()
      setAction({ quote: quote.data, x: Math.min(innerWidth - 65, Math.max(65, rect.left + rect.width / 2)), y: Math.max(5, rect.top - 40) })
    }
    document.addEventListener('selectionchange', update)
    window.addEventListener('scroll', clear, true)
    window.addEventListener('resize', clear)
    return () => {
      document.removeEventListener('selectionchange', update)
      window.removeEventListener('scroll', clear, true)
      window.removeEventListener('resize', clear)
    }
  }, [footer, queryClient])

  const insert = useCallback(() => {
    const editor = composer(footer)
    if (editor && action) insertComposerChip(editor, citationChipFor(action.quote))
    setAction(null)
  }, [action, footer])

  useLayoutEffect(() => {
    if (!action) return
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setAction(null)
      if (event.key !== 'Enter' || event.isComposing || event.repeat || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      event.preventDefault()
      event.stopPropagation()
      insert()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [action, insert])

  return action && createPortal(
    <button type="button" className="fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-lg border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-md hover:bg-accent"
      style={{ top: action.y, left: action.x }} onMouseDown={e => e.preventDefault()} onClick={insert}>
      <Quote className="size-3.5" /> Quote <kbd className="font-sans text-muted-foreground">Enter</kbd>
    </button>, document.body)
}

function composer(footer: RefObject<HTMLDivElement>) {
  return footer.current?.querySelector<HTMLElement>('[data-composer-input][contenteditable=true]')
}
