import type { Element, ElementContent, Root, RootContent } from 'hast'
import type { ReactNode } from 'react'
import type { InlinePart, InlineParts } from '@shared/lib/user-message/inline-parts'
import { QuotePreview } from './citation-chip'
import { MentionChip } from './mention-chip'
import { SentSecretChip } from './sent-secret-chip'

declare module 'hast' {
  interface ElementData {
    messagePart?: InlinePart
    agentSlug?: string
  }
}

export function MessagePart({ node, children }: { node?: Element; children?: ReactNode }) {
  const part = node?.data?.messagePart
  const agentSlug = node?.data?.agentSlug
  if (!part) return <>{children}</>
  switch (part.kind) {
    case 'citation': return <QuotePreview quote={part.citation} sent />
    case 'mention': return <MentionChip mention={part.mention} agentSlug={agentSlug} />
    case 'secret': return <SentSecretChip data-env-var={part.envVar} data-agent-slug={agentSlug} />
  }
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
        if (!prose && part.kind !== 'secret') return text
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
