import { toast } from 'sonner'
import type { Citation } from '@shared/lib/utils/citations'
import { locateExcerpt } from './citation'

function resolve(quote: Citation) {
  const root = Array.from(document.querySelectorAll<HTMLElement>('[data-quote-source]')).find(el =>
    el.dataset.quoteSource === quote.messageId && el.dataset.session === quote.sessionId &&
    el.dataset.agent === quote.agentSlug)
  if (!root) return null
  const prose = root.textContent ?? ''
  const start = locateExcerpt(prose, quote)
  return start === null ? null : { root, prose, start, end: start + quote.text.length }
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
  const { root, start, end } = match
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.textContent?.length ?? 0)
    if (start >= offset && start < next) range.setStart(node, start - offset)
    if (end <= next) {
      range.setEnd(node, end - offset)
      jumps.add(range)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      const scroller = root.closest('[data-testid="message-list"]')
      if (scroller) {
        const rect = range.getBoundingClientRect()
        scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3
      }
      return
    }
    offset = next
  }
}
