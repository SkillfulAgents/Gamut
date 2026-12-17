import type { Element, ElementContent, Root, RootContent } from 'hast'
import type { ReactNode } from 'react'
import type { InlinePart, InlineParts } from '@shared/lib/user-message/inline-parts'
import { chipViews } from './chip-views'

declare module 'hast' {
  interface ElementData {
    messagePart?: InlinePart
    agentSlug?: string
  }
}

export function MessagePart({ node, children }: { node?: Element; children?: ReactNode }) {
  const part = node?.data?.messagePart
  const agentSlug = node?.data?.agentSlug
  const Sent = part && chipViews.get(part.chip.kind)?.Sent
  return Sent && part ? <Sent chip={part.chip} agentSlug={agentSlug} /> : <>{children}</>
}

// Parse Markdown exactly once per send. Replace only text leaves, preserving
// surrounding emphasis, tables and lists. New children are literal text.
export function rehypeMessageParts({ inline, agentSlug }: { inline: InlineParts; agentSlug?: string }) {
  function walk(parent: Root | Element, prose: boolean) {
    parent.children = parent.children.flatMap((node): RootContent[] => {
      if (node.type === 'element') {
        walk(node, prose && !['code', 'pre', 'a'].includes(node.tagName))
        return [node]
      }
      if (node.type !== 'text') return [node]
      return inline.split(node.value).map((part): ElementContent => {
        if (typeof part === 'string') return { type: 'text', value: part }
        const text = { type: 'text' as const, value: part.presentationString }
        if (!prose && !chipViews.get(part.chip.kind)?.renderInCodeAndLinks) return text
        return {
          type: 'element', tagName: 'message-part', properties: {},
          data: { messagePart: part, agentSlug },
          children: [text],
        }
      })
    }) as Element['children']
  }
  return (tree: Root) => walk(tree, true)
}
