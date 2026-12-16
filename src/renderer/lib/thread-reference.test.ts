import { expect, it } from 'vitest'
import { CHIP_MARKER, chipFromMatch, formatChipMarker } from './chip-marker'
import { readThreadChip, threadChip } from './thread-reference'

it('preserves a live discussion link across draft restoration without embedding a reply', () => {
  const live = { version: 2, discussionId: crypto.randomUUID() } as const
  const marker = formatChipMarker(threadChip(live, 'Pricing | [review]'))
  const restored = chipFromMatch(Array.from(marker.matchAll(CHIP_MARKER))[0])!
  expect(readThreadChip(restored)).toEqual(live)
  expect(readThreadChip({ ...restored, referent: restored.referent + ':extra' })).toBeUndefined()
})
