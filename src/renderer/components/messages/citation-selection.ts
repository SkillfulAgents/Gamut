import { toast } from 'sonner'
import type { Citation } from '@shared/lib/utils/citations'
import { captureExcerpt, locateExcerpt, type CitationSource } from './citation'

// Range.toString() flattens adjacent cells into one word. Capture and jump
// must use the same offsets, including separators that have no DOM node.
function readProse(root: Element, separateCells = true) {
  let prose = ''
  const chunks: { node: Text; start: number; end: number }[] = []
  const tables = separateCells && root.querySelector('table')
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | (tables ? NodeFilter.SHOW_ELEMENT : 0))
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text) {
      if (tables && node.parentElement?.matches('table, thead, tbody, tfoot, tr')) continue
      if (!node.length) continue
      const start = prose.length
      prose += node.data
      chunks.push({ node, start, end: prose.length })
    } else if (node instanceof HTMLTableRowElement && node.rowIndex > 0) {
      prose += '\n'
    } else if (node instanceof HTMLTableCellElement && node.cellIndex > 0) {
      prose += '\t'
    }
  }
  return { prose, chunks }
}

export function captureSelection(source: CitationSource, root: Element, range: Range) {
  const { prose, chunks } = readProse(root)
  let start: number | undefined
  let end = 0
  for (const chunk of chunks) {
    if (!range.intersectsNode(chunk.node)) continue
    const from = chunk.node === range.startContainer ? chunk.start + range.startOffset : chunk.start
    const to = chunk.node === range.endContainer ? chunk.start + range.endOffset : chunk.end
    if (from >= to) continue
    start ??= from
    end = to
  }
  return start === undefined ? null : captureExcerpt(source, prose, start, end)
}

function resolve(quote: Citation) {
  const root = Array.from(document.querySelectorAll<HTMLElement>('[data-quote-source]')).find(el =>
    el.dataset.quoteSource === quote.messageId && el.dataset.session === quote.sessionId &&
    el.dataset.agent === quote.agentSlug)
  if (!root) return null
  let stream = readProse(root)
  let start = locateExcerpt(stream.prose, quote)
  // Older quotes used textContent, including in messages containing tables.
  if (start === null && root.querySelector('table')) {
    stream = readProse(root, false)
    start = locateExcerpt(stream.prose, quote)
  }
  return start === null ? null : { root, ...stream, start, end: start + quote.text.length }
}

export function excerptContext(quote: Citation) {
  const match = resolve(quote)
  if (!match) return null
  const { prose, start, end } = match
  return {
    before: (start > 85 ? '…' : '') + prose.slice(Math.max(0, start - 85), start),
    after: prose.slice(end, end + 85) + (end + 85 < prose.length ? '…' : ''),
  }
}

// Unlike an overlay, a native range supports immediate copy and clears on click.
const jumps = new WeakSet<Range>()
export const isSourceJump = (range: Range) => jumps.has(range)

export function selectSource(quote: Citation) {
  const match = resolve(quote)
  if (!match) {
    toast('Original passage unavailable')
    return
  }
  const { root, chunks, start, end } = match
  const first = chunks.find(chunk => chunk.end > start)
  const last = chunks.findLast(chunk => chunk.start < end)
  if (!first || !last) return
  const range = document.createRange()
  range.setStart(first.node, Math.max(0, start - first.start))
  range.setEnd(last.node, Math.min(last.node.length, end - last.start))
  jumps.add(range)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  // The transcript scrolls vertically, but a wide Markdown table has its own
  // horizontal viewport. Reveal the first quoted cell in that viewport too.
  first.node.parentElement?.closest('td, th')?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  const scroller = root.closest('[data-testid="message-list"]')
  if (scroller) {
    const rect = range.getBoundingClientRect()
    scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3
  }
}
