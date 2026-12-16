import { expect, it } from 'vitest'
import { CHIP_MARKER, chipFromMatch, formatChipMarker } from './chip-marker'
import { readThreadChip, threadChip } from './thread-reference'

const reference = { version: 1, childId: crypto.randomUUID(), throughMessageUuid: crypto.randomUUID() } as const

it.each(['teammate', 'agent'] as const)('preserves the %s cutoff and attachment time in a saved draft', (kind) => {
  const draft = { ...reference, kind, attachedAt: '2026-12-15T22:55:58.001Z' }
  const title = 'Pricing | [review] for 2 people'
  const text = formatChipMarker(threadChip(draft, title))
  const match = Array.from(text.matchAll(CHIP_MARKER))[0]
  const saved = chipFromMatch(match)!
  expect(saved.label).toBe(title)
  expect(readThreadChip(saved)).toEqual(draft)
})

it('opens older agent references and rejects invalid kinds and cutoffs', () => {
  const old = threadChip(reference, 'Older discussion')
  expect(readThreadChip(old)).toEqual(reference)
  expect(readThreadChip({ ...old, referent: old.referent + ':invalid:1797361000000' })).toBeUndefined()
  expect(readThreadChip({ ...old, referent: reference.childId + ':garbage' })).toBeUndefined()
})
