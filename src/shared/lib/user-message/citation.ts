import { citationSchema, type Citation } from '../utils/citations'
import type { Chip } from './chip-marker'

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
