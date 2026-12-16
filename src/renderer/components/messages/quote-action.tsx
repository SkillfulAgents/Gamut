import { formatChipMarker } from '@renderer/lib/chip-marker'
import { fillSessionComposer } from './composer-focus'
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { resolveRouteAgentId, type ApiAgent } from '@renderer/hooks/use-agents'
import { Quote } from 'lucide-react'
import { citationSchema } from '@shared/lib/utils/citations'
import { citationChipFor } from './citation'
import { captureSelection, isSourceJump } from './citation-selection'
import { insertComposerChip } from './markdown-composer-editor'

export function QuoteAction({ footer }: { footer: RefObject<HTMLDivElement> }) {
  const queryClient = useQueryClient()
  const [action, setAction] = useState<{ root: HTMLElement; range: Range; x: number; y: number } | null>(null)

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
      if (!range.toString().trim()) return
      const rect = range.getBoundingClientRect()
      const inset = root.dataset.thread ? 125 : 65
      setAction({ root, range: range.cloneRange(), x: Math.min(innerWidth - inset, Math.max(inset, rect.left + rect.width / 2)), y: Math.max(5, rect.top - 40) })
    }
    document.addEventListener('selectionchange', update)
    window.addEventListener('scroll', clear, true)
    window.addEventListener('resize', clear)
    return () => {
      document.removeEventListener('selectionchange', update)
      window.removeEventListener('scroll', clear, true)
      window.removeEventListener('resize', clear)
    }
  }, [footer])

  const insert = useCallback((inMain = false) => {
    const editor = composer(footer)
    setAction(null)
    if (!editor || !action?.root.isConnected) return
    const { root, range } = action
    const { agent, session, quoteSource } = root.dataset
    if (!agent || !session || !quoteSource) return
    const agents = queryClient.getQueryData<ApiAgent[]>(['agents'])
    const id = resolveRouteAgentId(agent, agents)
    const agentName = agents?.find(item => item.slug === id)?.name
    const quote = citationSchema.safeParse(captureSelection(
      { agentSlug: agent, agentName, sessionId: session, messageId: quoteSource, threadId: root.dataset.thread }, root, range,
    ))
    if (quote.success && inMain) fillSessionComposer(session, formatChipMarker(citationChipFor(quote.data)))
    else if (quote.success) insertComposerChip(editor, citationChipFor(quote.data))
  }, [action, footer, queryClient])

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
    <div className="fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-lg border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-md hover:bg-accent"
      style={{ top: action.y, left: action.x }}>
      <button type="button" className="flex items-center gap-1.5" onMouseDown={e => e.preventDefault()} onClick={() => insert()}>
        <Quote className="size-3.5" /> Quote <kbd className="font-sans text-muted-foreground">Enter</kbd>
      </button>
      {action.root.dataset.thread && <button type="button" className="ml-1 border-l pl-2 hover:underline" onMouseDown={e => e.preventDefault()} onClick={() => insert(true)}>Quote in main</button>}
    </div>, document.body)
}

function composer(footer: RefObject<HTMLDivElement>) {
  return footer.current?.querySelector<HTMLElement>('[data-composer-input][contenteditable=true]')
}
