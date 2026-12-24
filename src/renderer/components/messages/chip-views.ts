import type { ChipName } from '@shared/lib/user-message/registry'
import type { ComposerChipKind } from './composer-chips'
import { citationChip } from './citation-chip'
import { agentChip, userChip } from './mention-chips'
import { secretChip } from './secret-chip'

// The renderer must provide a view for every kind understood by the server.
const views = {
  secret: secretChip,
  user: userChip,
  agent: agentChip,
  citation: citationChip,
} satisfies Record<ChipName, ComposerChipKind>

export const chipViews: ReadonlyMap<string, ComposerChipKind> = new Map(Object.entries(views))
