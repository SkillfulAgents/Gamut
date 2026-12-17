import { secretKind } from '@shared/lib/user-message/draft'
import { formatChipMarker } from '@renderer/lib/chip-marker'
import type { ComposerChipKind } from './composer-chips'
import { SecretChipMenu } from './secret-chip-menu'
import { maskedSecretLabel, SECRET_CHIP_CLASS } from './sent-secret-chip'

/** A key saved to the agent's `.env`: the referent is its env var, the label its name. */
export const secretChip: ComposerChipKind = {
  ...secretKind,
  render: (chip) => ['span', {
    'data-testid': 'secured-secret',
    class: SECRET_CHIP_CLASS,
  }, maskedSecretLabel(chip.label)],
  Menu: SecretChipMenu,
}

export function secretMarker(secret: { key: string; envVar: string }): string {
  return formatChipMarker({ kind: 'secret', referent: secret.envVar, label: secret.key })
}
