import type { ElementContent, Root } from 'hast'
import { SKIP, visit } from 'unist-util-visit'

/** The placeholder secretChip.toAgentText writes into the transcript. */
export const SENT_SECRET_REFERENCE = /\[Key saved to \.env - ([A-Z0-9_]+)\]/
export const SENT_SECRET_TAG = 'sent-secret-chip'

export function rehypeSentSecrets({ agentSlug }: { agentSlug?: string }) {
  const references = new RegExp(SENT_SECRET_REFERENCE, 'g')
  return (tree: Root) => {
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || index === undefined) return
      const parts: ElementContent[] = []
      let end = 0
      for (const match of node.value.matchAll(references)) {
        if (match.index > end) parts.push({ type: 'text', value: node.value.slice(end, match.index) })
        parts.push({
          type: 'element',
          tagName: SENT_SECRET_TAG,
          properties: { dataEnvVar: match[1], dataAgentSlug: agentSlug },
          // Code copy and diagram fences still read the original source.
          children: [{ type: 'text', value: match[0] }],
        })
        end = match.index + match[0].length
      }
      if (!end) return
      if (end < node.value.length) parts.push({ type: 'text', value: node.value.slice(end) })
      parent.children.splice(index, 1, ...parts)
      return [SKIP, index + parts.length]
    })
  }
}
