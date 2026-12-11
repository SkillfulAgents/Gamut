// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDatabase, type TestDatabase } from '../testing/create-test-database'
import { user } from '../schema'
import { DEFAULT_PERSON_COLOR, PERSON_COLORS } from '@shared/lib/person-color'
import { legacyPersonColor, storePersonColors } from './0012-store-person-colors'

let handle: TestDatabase

beforeEach(async () => {
  handle = await createTestDatabase()
})

afterEach(async () => {
  await handle.close()
})

/** A row as the schema migration leaves an existing account: on the column's default. */
async function addExistingUser(id: string): Promise<void> {
  const now = new Date()
  await handle.db.insert(user).values({ id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now }).run()
}

async function colorOf(id: string) {
  return (await handle.db.select({ color: user.avatarColor }).from(user).where(eq(user.id, id)).get())?.color
}

describe('data migration 12: store person colors', () => {
  it('gives the color each client used to work out from the id', () => {
    // Pinned from the rule the web and iOS apps shared: hash the id, index the orb palette's twelve.
    expect(legacyPersonColor('u1')).toBe('tonal-teal')
    expect(legacyPersonColor('user-1')).toBe('tonal-purple')
    expect(legacyPersonColor('test-user-id')).toBe('tonal-green')
    expect(legacyPersonColor('')).toBe('tonal-red')
    expect(new Set(Array.from({ length: 500 }, (_, i) => legacyPersonColor(`id-${i}`)))).toEqual(new Set(PERSON_COLORS))
  })

  it('stores for every existing account the color it was drawn in', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `person-${i}`)
    for (const id of ids) await addExistingUser(id)
    for (const id of ids) expect(await colorOf(id)).toBe(DEFAULT_PERSON_COLOR)

    await storePersonColors.run(handle.db)

    for (const id of ids) expect(await colorOf(id)).toBe(legacyPersonColor(id))
    // Not all one color: the forty really were spread.
    expect(new Set(ids.map(legacyPersonColor)).size).toBeGreaterThan(6)
  })

  it('does nothing to an empty table, and running twice changes nothing', async () => {
    await storePersonColors.run(handle.db)
    await addExistingUser('person-a')
    await storePersonColors.run(handle.db)
    const first = await colorOf('person-a')
    await storePersonColors.run(handle.db)
    expect(await colorOf('person-a')).toBe(first)
  })

  it('leaves a color that was assigned alone', async () => {
    // A re-run after a crash must not undo what sign-up gave someone.
    await addExistingUser('person-a')
    const assigned = PERSON_COLORS.find((color) => color !== legacyPersonColor('person-a') && color !== DEFAULT_PERSON_COLOR)!
    await handle.db.update(user).set({ avatarColor: assigned }).where(eq(user.id, 'person-a')).run()
    await storePersonColors.run(handle.db)
    expect(await colorOf('person-a')).toBe(assigned)
  })
})
