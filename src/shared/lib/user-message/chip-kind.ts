import type { Mention } from '../utils/mentions'
import type { Chip, ChipContext } from './chip-marker'

export interface References {
  tokens: Map<string, Chip>
  mentions: Mention[]
  silent: boolean
}

export interface SendContext extends ChipContext {
  silent?: boolean
  /** The session the draft is sent into, absent for a new session. */
  sessionId?: string
  /** Includes attachment paths and any suffix. Read lazily when reserving tokens. */
  authoredText: () => string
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
  /** Defaults to preserving the full marker on the clipboard and on recovery. */
  clipboardText?: (chip: Chip) => string
  toDraft?: (chip: Chip, agentId: (slug: string) => string) => string
  /** A chip holding user-visible prose must be checked for keys, even when truncated. */
  literal?: { name: string; text: (chip: Chip) => string }
  opensSilently?: boolean
  isBacked?: (chip: Chip, context: ChipContext) => boolean
}
