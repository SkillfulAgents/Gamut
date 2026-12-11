/**
 * A person's avatar color used to be worked out in each client from their
 * user id. It is a column now (`user.avatar_color`), which the schema
 * migration added with one default for every row. Store for each account that
 * existed the color it had been drawn in, so nobody's avatar changes.
 *
 * This file is the only place the old rule remains. It is frozen here, not
 * imported from the palette, so a later change to the palette cannot alter
 * what this migration writes.
 *
 * Re-running is safe: it only touches rows still on the default, and gives
 * each the same color as before.
 */
import { and, eq } from 'drizzle-orm'
import { inList } from '../bound-parameters'
import { user } from '../schema'
import { DEFAULT_PERSON_COLOR, type PersonColor } from '@shared/lib/person-color'
import type { DataMigration } from './index'

/** The twelve colors in the order the old rule indexed them (the orb palette's order). */
const LEGACY_ORDER: readonly PersonColor[] = [
  'tonal-red', 'tonal-orange', 'tonal-green', 'tonal-forest', 'tonal-teal', 'tonal-blue',
  'tonal-cobalt', 'tonal-purple', 'tonal-pink', 'tonal-brown', 'tonal-chocolate', 'tonal-grey',
]

/** The color the web and iOS clients drew for this user id before colors were stored. */
export function legacyPersonColor(userId: string): PersonColor {
  const hash = Array.from(userId).reduce((value, char) => (Math.imul(value, 31) + char.codePointAt(0)!) >>> 0, 0)
  return LEGACY_ORDER[hash % LEGACY_ORDER.length]
}

export const storePersonColors: DataMigration = {
  id: 12,
  name: 'store-person-colors',
  async run(db) {
    const rows = await db.select({ id: user.id }).from(user).where(eq(user.avatarColor, DEFAULT_PERSON_COLOR)).all()
    const idsByColor = new Map<PersonColor, string[]>()
    for (const { id } of rows) {
      const color = legacyPersonColor(id)
      // Already what the row holds.
      if (color === DEFAULT_PERSON_COLOR) continue
      idsByColor.set(color, [...(idsByColor.get(color) ?? []), id])
    }
    for (const [color, ids] of idsByColor) {
      await db.update(user).set({ avatarColor: color })
        .where(and(inList(user.id, ids), eq(user.avatarColor, DEFAULT_PERSON_COLOR))).run()
    }
  },
}
