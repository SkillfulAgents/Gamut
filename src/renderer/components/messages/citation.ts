import { citationSchema, type Citation } from '@shared/lib/utils/citations'
import type { Chip } from '@renderer/lib/chip-marker'

// A matching hint only. Never carry unselected neighboring words to another chat.
function fingerprint(text: string) {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash, 31) + text.charCodeAt(i) | 0
  return hash
}

export type CitationSource = Pick<Citation, 'agentSlug' | 'agentName' | 'sessionId' | 'messageId' | 'threadId'>

export function captureExcerpt(source: CitationSource,
  prose: string, start: number, end: number): Citation {
  return {
    ...source, version: 1, start, end, text: prose.slice(start, end),
    before: fingerprint(prose.slice(Math.max(0, start - 48), start)),
    after: fingerprint(prose.slice(end, end + 48)),
  }
}

export function locateExcerpt(prose: string, quote: Citation): number | null {
  const { text, before, after } = quote
  // Exact coordinates win even if the same context occurs several times.
  if (prose.slice(quote.start, quote.end) === text &&
    fingerprint(prose.slice(Math.max(0, quote.start - 48), quote.start)) === before &&
    fingerprint(prose.slice(quote.end, quote.end + 48)) === after) return quote.start
  let found: number | null = null
  for (let at = prose.indexOf(text); at >= 0; at = prose.indexOf(text, at + 1)) {
    const end = at + text.length
    const left = fingerprint(prose.slice(Math.max(0, at - 48), at)) === before
    const right = fingerprint(prose.slice(end, end + 48)) === after
    if (!left && !right) continue
    if (found !== null) return null
    found = at
  }
  return found
}

export function citationChipFor(quote: Citation): Chip {
  const { text, ...source } = citationSchema.parse(quote)
  return { kind: 'citation', referent: encodeURIComponent(JSON.stringify(source)), label: text }
}

export function readCitation(chip: Chip): Citation | null {
  if (chip.kind !== 'citation') return null
  try {
    return citationSchema.parse({ ...JSON.parse(decodeURIComponent(chip.referent)), text: chip.label })
  } catch {
    return null
  }
}
