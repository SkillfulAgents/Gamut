import type { Chip } from './chip-marker'
import type { ChipKind } from './chip-kind'

const keyReference = (chip: Chip) => '[Key saved to .env - ' + chip.referent + ']'

export const secretKind: ChipKind = {
  accepts: chip => /^[A-Z0-9_]+$/.test(chip.referent),
  isBacked: (chip, { secretEnvVars }) => !secretEnvVars || secretEnvVars.has(chip.referent),
  presentationString: keyReference,
  clipboardText: () => '[Saved key]',
  // The transcript has only the env var. Preserve the reference on recovery.
  toDraft: keyReference,
  format: {
    read(text, refs) {
      for (const [token, envVar] of text.matchAll(/\[Key saved to \.env - ([A-Z0-9_]+)\]/g)) {
        refs.tokens.set(token, { kind: 'secret', referent: envVar, label: envVar })
      }
      return text
    },
    writer: () => ({ write: keyReference }),
  },
}
