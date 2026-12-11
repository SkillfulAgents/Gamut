import { describe, expect, it } from 'vitest'
import { DEFAULT_ORBS } from '@shared/lib/types/agent-avatar-orbs'
import { DEFAULT_PERSON_COLOR, PERSON_COLORS, personColorOf } from './person-color'

describe('person colors', () => {
  it('hands out twelve distinct colourways of the orb palette, the default last', () => {
    expect(new Set(PERSON_COLORS).size).toBe(12)
    const palette = new Set(DEFAULT_ORBS.map((orb) => orb.name))
    for (const color of PERSON_COLORS) expect(palette.has(color)).toBe(true)
    expect(PERSON_COLORS.at(-1)).toBe(DEFAULT_PERSON_COLOR)
  })

  it('keeps the keys stored in user.avatar_color', () => {
    // A row may hold any of these. Removing or renaming one turns those people the default color.
    expect([...PERSON_COLORS].sort()).toEqual([
      'tonal-blue', 'tonal-brown', 'tonal-chocolate', 'tonal-cobalt', 'tonal-forest', 'tonal-green',
      'tonal-grey', 'tonal-orange', 'tonal-pink', 'tonal-purple', 'tonal-red', 'tonal-teal',
    ])
  })

  it('reads a known value as itself and anything else as the default', () => {
    expect(personColorOf('tonal-pink')).toBe('tonal-pink')
    for (const value of [undefined, null, '', 'tonal-amber', 'Pink', 7]) expect(personColorOf(value)).toBe(DEFAULT_PERSON_COLOR)
  })
})
