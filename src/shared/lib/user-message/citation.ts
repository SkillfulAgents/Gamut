import { appendCitations, citationSchema, parseCitations, type Citation } from '../utils/citations'
import type { ChipKind } from './chip-kind'
import { agentForSlug, type Chip } from './chip-marker'

export const quoteText = (text: string) => '“' + text + '”'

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

const quotedLabel = (chip: Chip) => quoteText(chip.label)

export const citationKind: ChipKind = {
  accepts: chip => !!readCitation(chip),
  presentationString: quotedLabel,
  clipboardText: quotedLabel,
  literal: { name: 'quote', text: chip => chip.label },
  format: {
    read(text, refs) {
      const { cleanText, citations } = parseCitations(text)
      citations?.forEach((quote, token) => refs.tokens.set(token, citationChipFor(quote)))
      return cleanText
    },
    writer({ agents, agentSlug, sessionId, authoredText }) {
      const citations = new Map<string, Citation>()
      let next = 1
      let reserved: string | undefined
      return {
        write(chip) {
          // Each send has its own numbering. Leave literal tokens in the draft alone.
          reserved ??= authoredText()
          let token: string
          do { token = '〔quote-' + next++ + '〕' } while (reserved.includes(token))
          citations.set(token, readCitation(chip)!)
          return token
        },
        append(body) {
          if (!citations.size) return body
          const id = (slug: string) => agentForSlug(agents, slug)?.slug ?? slug
          const recipient = agentSlug && id(agentSlug)
          return appendCitations(body, citations, quote => {
            if (!recipient) return ''
            if (id(quote.agentSlug) !== recipient) return 'other'
            // A side thread can share its parent's session ID but has its own context.
            return quote.sessionId === sessionId && !quote.threadId ? 'current' : 'own'
          })
        },
      }
    },
  },
}
