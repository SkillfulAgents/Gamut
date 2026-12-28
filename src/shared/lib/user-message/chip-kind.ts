import type { Mention } from '../utils/mentions'
import type { Chip, ChipContext } from './chip-marker'

export interface References {
  tokens: Map<string, Chip>
  mentions: Mention[]
  silent: boolean
}

export interface SendContext extends ChipContext {
  silent?: boolean
}

/** A format owns one transcript representation. Several kinds can share a
 * block (people and agents both contribute to the same mentions list). */
export interface ChipFormat {
  read: (text: string, refs: References) => string
  writer: (context: SendContext) => {
    write: (chip: Chip) => string
    append?: (body: string) => string
  }
}

export interface ChipKind {
  format: ChipFormat
  accepts: (chip: Chip) => boolean
  presentationString: (chip: Chip) => string
  /** Readable clipboard label, defaulting to the chip's presentation string. */
  clipboardText?: (chip: Chip) => string
  toDraft?: (chip: Chip, agentId: (slug: string) => string) => string
  opensSilently?: boolean
  isBacked?: (chip: Chip, context: ChipContext) => boolean
}
