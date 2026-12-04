import type { Element, ElementContent, Root } from 'hast'
import { askChoices } from '@shared/lib/utils/mentions'

/** The element an ask's answers become; agent-markdown draws it as a row of answer buttons. */
export const ASK_ROW_TAG = 'ask-item'

// Markdown reads `[q](ask: "A|B")` as a link to exactly `ask:` with the choices as its title.
const ASK_HREF = /^ask:$/i
// The answers go under the paragraph, item, heading or cell that asks, so the sentence around the question reads whole.
const BLOCKS = new Set(['p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th'])
const SUBLISTS = new Set(['ul', 'ol'])

const textOf = (node: ElementContent): string =>
  node.type === 'text' ? node.value : node.type === 'element' ? node.children.map(textOf).join('') : ''

const GRID_CLASS = ['mt-1.5', 'mb-1', 'grid', 'grid-cols-[fit-content(40%)_minmax(0,1fr)]', 'items-start', 'gap-x-2', 'gap-y-1.5']

/**
 * Rehype plugin: each `[question](ask: "A|B")` link reads as its question,
 * and an `ask-item` row carrying the question, its choices as written and the
 * session goes at the end of the block that holds it, before an item's
 * sublist. It runs before the link filter, which would otherwise drop the
 * unknown scheme.
 */
export function rehypeAsks(options: { sessionId: string }) {
  const walk = (node: Root | Element): Element[] => {
    const rows: Element[] = []
    for (const child of node.children) {
      if (child.type !== 'element') continue
      const { href, title } = child.properties
      if (child.tagName === 'a' && typeof href === 'string' && ASK_HREF.test(href)) {
        const question = textOf(child).trim()
        child.tagName = 'span'
        child.properties = {}
        if (question) {
          rows.push({
            type: 'element',
            tagName: ASK_ROW_TAG,
            properties: { dataQuestion: question, dataChoices: typeof title === 'string' ? title : '', dataSessionId: options.sessionId },
            children: [],
          })
        }
        continue
      }
      rows.push(...walk(child))
    }
    if (node.type !== 'element' || !BLOCKS.has(node.tagName) || rows.length === 0) return rows
    // Two asks in one block: each row names its question, or the rows would read alike, and a
    // shared grid lines their answers up under one another.
    if (rows.length > 1) for (const row of rows) row.properties.dataLabeled = 'true'
    const placed: Element[] = rows.length > 1 ? [{ type: 'element', tagName: 'span', properties: { className: GRID_CLASS }, children: rows }] : rows
    const sublist = node.children.findIndex((child) => child.type === 'element' && SUBLISTS.has(child.tagName))
    node.children.splice(sublist === -1 ? node.children.length : sublist, 0, ...placed)
    return []
  }
  return (tree: Root) => {
    walk(tree)
  }
}

/** The ask an `ask-item` row carries. */
export function askOf(node: Element | undefined): { question: string; choices: string[]; sessionId: string; labeled: boolean } | null {
  const { dataQuestion: question, dataChoices: choices, dataSessionId: sessionId, dataLabeled: labeled } = node?.properties ?? {}
  if (typeof question !== 'string' || typeof choices !== 'string' || typeof sessionId !== 'string') return null
  return { question, choices: askChoices(choices), sessionId, labeled: labeled === 'true' }
}
