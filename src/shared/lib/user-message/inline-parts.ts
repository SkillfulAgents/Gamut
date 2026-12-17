import type { Citation, Citations } from '../utils/citations'
import { citationChipFor, quoteText } from './citation'
import type { Mention } from '../utils/mentions'
import { formatChipMarker } from './chip-marker'

export class MentionPart {
  readonly kind = 'mention'
  constructor(readonly mention: Mention) {}

  get presentationString() {
    return '@' + this.mention.name
  }

  toDraft(agentId: (slug: string) => string) {
    const { mention } = this
    return formatChipMarker({
      kind: mention.kind,
      referent: mention.kind === 'user' ? mention.id : agentId(mention.slug),
      label: mention.name,
    })
  }
}

export class SavedKeyPart {
  readonly kind = 'secret'
  constructor(readonly envVar: string, readonly presentationString: string) {}

  // The transcript only has the env var. Keep the original reference on recovery.
  toDraft() {
    return this.presentationString
  }
}

export class CitationPart {
  readonly kind = 'citation'
  constructor(readonly citation: Citation) {}

  get presentationString() {
    return quoteText(this.citation.text)
  }

  toDraft() {
    return formatChipMarker(citationChipFor(this.citation))
  }
}

export type InlinePart = MentionPart | SavedKeyPart | CitationPart

const savedKey = /\[Key saved to \.env - ([A-Z0-9_]+)\]/
export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Resolve only references belonging to this send. The same matcher runs on
 * Markdown text nodes, plain text, and drafts being recovered from the queue. */
export class InlineParts {
  private readonly tokens = new Map<string, InlinePart>()
  private readonly pattern?: RegExp

  constructor(mentions: readonly Mention[], userText?: string, citations?: Citations) {
    for (const [token, quote] of citations ?? []) this.tokens.set(token, new CitationPart(quote))
    for (const mention of mentions) {
      const part = new MentionPart(mention)
      this.tokens.set(part.presentationString, part)
    }
    // Longest first, so @Ann Lee wins over @Ann.
    const patterns = [...this.tokens.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp)
    if (userText && savedKey.test(userText)) patterns.push(savedKey.source)
    if (patterns.length) this.pattern = new RegExp(patterns.join('|'), 'g')
  }

  get empty() {
    return !this.pattern
  }

  split(text: string): (string | InlinePart)[] {
    if (!this.pattern) return [text]
    const parts: (string | InlinePart)[] = []
    let end = 0
    for (const match of text.matchAll(this.pattern)) {
      if (end < match.index) parts.push(text.slice(end, match.index))
      parts.push(this.tokens.get(match[0]) ?? new SavedKeyPart(match[1], match[0]))
      end = match.index + match[0].length
    }
    if (end < text.length) parts.push(text.slice(end))
    return parts
  }

  present(text: string) {
    if (this.empty) return text
    return this.split(text).map(part => typeof part === 'string' ? part : part.presentationString).join('')
  }

  toDraft(text: string, agentId: (slug: string) => string) {
    return this.split(text).map(part => typeof part === 'string' ? part : part.toDraft(agentId)).join('')
  }
}
