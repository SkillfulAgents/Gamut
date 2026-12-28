import { formatChipMarker, type Chip } from './chip-marker'
import { chipKinds } from './registry'

export class InlinePart {
  constructor(readonly chip: Chip) {}

  get presentationString() {
    return chipKinds.get(this.chip.kind)!.presentationString(this.chip)
  }

  get clipboardText() {
    return chipKinds.get(this.chip.kind)!.clipboardText?.(this.chip) ?? this.presentationString
  }

  toDraft(agentId: (slug: string) => string) {
    const kind = chipKinds.get(this.chip.kind)!
    return kind.toDraft?.(this.chip, agentId) ?? formatChipMarker(this.chip)
  }
}

export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Resolve only references belonging to this send. The same matcher runs on
 * Markdown text nodes, plain text, and drafts being recovered from the queue. */
export class InlineParts {
  private readonly pattern?: RegExp

  constructor(private readonly tokens: ReadonlyMap<string, Chip>) {
    // Longest first, so @Ann Lee wins over @Ann.
    const patterns = [...tokens.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp)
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
      parts.push(new InlinePart(this.tokens.get(match[0])!))
      end = match.index + match[0].length
    }
    if (end < text.length) parts.push(text.slice(end))
    return parts
  }

  present(text: string, show = (part: InlinePart) => part.presentationString) {
    if (this.empty) return text
    return this.split(text).map(part => typeof part === 'string' ? part : show(part)).join('')
  }

  toDraft(text: string, agentId: (slug: string) => string) {
    return this.split(text).map(part => typeof part === 'string' ? part : part.toDraft(agentId)).join('')
  }
}
