import { citationKind } from './citation'
import { agentKind, userKind } from './mentions'
import { secretKind } from './secret'
import type { ChipKind } from './chip-kind'

// Read trailing blocks from the outside in. A send appends them in reverse.
// Kinds sharing a format also share one reader and one writer per send.
const kinds = {
  user: userKind,
  agent: agentKind,
  citation: citationKind,
  secret: secretKind,
} satisfies Record<string, ChipKind>

export type ChipName = keyof typeof kinds
export const chipKinds: ReadonlyMap<string, ChipKind> = new Map(Object.entries(kinds))
export const chipFormats = [...new Set(Object.values(kinds).map(kind => kind.format))]
