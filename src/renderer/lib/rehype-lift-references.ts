import type { ElementContent, Properties, Root } from 'hast'
import { SKIP, visit } from 'unist-util-visit'

/**
 * Replaces each match of `reference` in a text node with an element named
 * `tagName`, which a Markdown component then draws. The match stays as the
 * element's text, so code copy and diagram fences still read the original source.
 */
export function liftReferences(tree: Root, reference: RegExp, tagName: string, properties: (match: RegExpMatchArray) => Properties) {
  const references = new RegExp(reference, 'g')
  visit(tree, 'text', (node, index, parent) => {
    if (!parent || index === undefined) return
    const parts: ElementContent[] = []
    let end = 0
    for (const match of node.value.matchAll(references)) {
      if (match.index > end) parts.push({ type: 'text', value: node.value.slice(end, match.index) })
      parts.push({ type: 'element', tagName, properties: properties(match), children: [{ type: 'text', value: match[0] }] })
      end = match.index + match[0].length
    }
    if (!end) return
    if (end < node.value.length) parts.push({ type: 'text', value: node.value.slice(end) })
    parent.children.splice(index, 1, ...parts)
    return [SKIP, index + parts.length]
  })
}
