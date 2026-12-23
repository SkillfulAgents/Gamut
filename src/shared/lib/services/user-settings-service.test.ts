// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('../db', () => ({
  get db() { return testDb },
}))

import { setMaxBoundParameters } from '../db/bound-parameters'
import {
  browserTimezoneReportSchema,
  getDefaultUserSettings,
  getUserSettings,
  getUserSettingsForUsers,
  initializeTimezoneFromBrowser,
  updateUserSettings,
} from './user-settings-service'

/** Makes this process's own time zone read as `timeZone`, as it does on a server that runs in it. */
function serverRunsIn(timeZone: string): void {
  const resolved = Intl.DateTimeFormat().resolvedOptions()
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...resolved, timeZone })
}

describe('user-settings-service', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
  })

  afterEach(async () => {
    await handle.close()
  })

  it('returns the defaults and seeds a row for a user with none', async () => {
    expect(await getUserSettings('u1')).toEqual(getDefaultUserSettings())
    const rows = await testDb.select().from(schema.userSettings).where(eq(schema.userSettings.userId, 'u1')).all()
    expect(rows).toHaveLength(1)
  })

  it('enables avatar decorations by default and remembers each user’s choice', async () => {
    expect((await getUserSettings('u1')).avatarAddonsEnabled).toBe(true)
    await updateUserSettings('u1', { avatarAddonsEnabled: false })
    await updateUserSettings('u1', { theme: 'dark' })
    expect((await getUserSettings('u1')).avatarAddonsEnabled).toBe(false)
    expect((await getUserSettings('u2')).avatarAddonsEnabled).toBe(true)
  })

  describe('getUserSettingsForUsers', () => {
    afterEach(() => {
      setMaxBoundParameters(undefined)
      vi.restoreAllMocks()
    })

    it('answers for every id in one statement: stored settings, and defaults for a missing or invalid row', async () => {
      await updateUserSettings('stored', { notifications: { ...getDefaultUserSettings().notifications, sessionComplete: false } })
      await testDb.insert(schema.userSettings).values({ userId: 'corrupt', settings: '{not json', updatedAt: new Date(0) }).run()
      const select = vi.spyOn(testDb, 'select')

      const settings = await getUserSettingsForUsers(['stored', 'missing', 'corrupt', 'stored'])

      expect(select).toHaveBeenCalledTimes(1)
      expect([...settings.keys()].sort()).toEqual(['corrupt', 'missing', 'stored'])
      expect(settings.get('stored')?.notifications.sessionComplete).toBe(false)
      expect(settings.get('missing')).toEqual(getDefaultUserSettings())
      expect(settings.get('corrupt')).toEqual(getDefaultUserSettings())
    })

    it('writes nothing for a user with no row', async () => {
      await getUserSettingsForUsers(['missing'])

      expect(await testDb.select().from(schema.userSettings).all()).toHaveLength(0)
    })

    it('asks nothing of the database for no users', async () => {
      const select = vi.spyOn(testDb, 'select')

      expect((await getUserSettingsForUsers([])).size).toBe(0)
      expect(select).not.toHaveBeenCalled()
    })

    it('splits the read when the ids exceed what one statement may bind', async () => {
      setMaxBoundParameters(2)
      for (const id of ['a', 'b', 'c', 'd', 'e']) await updateUserSettings(id, { theme: 'dark' })
      const select = vi.spyOn(testDb, 'select')

      const settings = await getUserSettingsForUsers(['a', 'b', 'c', 'd', 'e'])

      expect(select).toHaveBeenCalledTimes(3)
      expect([...settings.values()].map((s) => s.theme)).toEqual(['dark', 'dark', 'dark', 'dark', 'dark'])
    })
  })

  it('merges a partial update into the stored document', async () => {
    await updateUserSettings('u1', { theme: 'dark' })
    const updated = await updateUserSettings('u1', { notifications: { ...getDefaultUserSettings().notifications, sessionComplete: false } })
    expect(updated.theme).toBe('dark')
    expect(updated.notifications.sessionComplete).toBe(false)
    expect(updated.notifications.enabled).toBe(true) // untouched nested field survives
    expect(await getUserSettings('u1')).toEqual(updated)
  })

  it('keeps every field when two updates overlap', async () => {
    // Each update reads, merges and writes with awaits in between. Without a
    // compare-and-swap the second read sees the first's snapshot and its
    // write silently reverts the first's change.
    await Promise.all([
      updateUserSettings('u1', { theme: 'dark' }),
      updateUserSettings('u1', { autoCheckUpdates: false }),
    ])
    const settings = await getUserSettings('u1')
    expect(settings.theme).toBe('dark')
    expect(settings.autoCheckUpdates).toBe(false)
  })

  it('merges onto a write that landed between its read and its write', async () => {
    await updateUserSettings('u1', { theme: 'light' })
    // Another process changes the document while this update is in flight:
    // the first select of the update has happened when this write lands.
    const intrude = () => testDb.update(schema.userSettings)
      .set({ settings: JSON.stringify({ ...getDefaultUserSettings(), theme: 'dark' }) })
      .where(eq(schema.userSettings.userId, 'u1')).run()
    // Wrap the builder chain so the terminal get() of the next select runs the
    // intruding write after it has read.
    const afterGet = (builder: object): object => new Proxy(builder, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function') return value
        if (prop === 'get') {
          return async (...args: unknown[]) => {
            const row = await value.apply(target, args)
            await intrude()
            return row
          }
        }
        return (...args: unknown[]) => {
          const out = value.apply(target, args)
          return out && typeof out === 'object' ? afterGet(out) : out
        }
      },
    })
    const select = testDb.select.bind(testDb)
    let intruded = false
    vi.spyOn(testDb, 'select').mockImplementation(((...args: unknown[]) => {
      const query = (select as (...a: unknown[]) => object)(...args)
      if (intruded) return query
      intruded = true
      return afterGet(query)
    }) as never)

    const updated = await updateUserSettings('u1', { autoCheckUpdates: false })
    expect(updated.theme).toBe('dark') // the intruding write was re-read, not overwritten
    expect(updated.autoCheckUpdates).toBe(false)
  })

  describe('initializeTimezoneFromBrowser', () => {
    beforeEach(() => serverRunsIn('UTC'))
    afterEach(() => vi.restoreAllMocks())

    /** A document as it was stored before `timezoneInitialized` existed. */
    async function storeDocumentWithoutTheFlag(userId: string, timezone: string | undefined): Promise<void> {
      const document: Record<string, unknown> = { ...getDefaultUserSettings(), timezone }
      delete document.timezoneInitialized
      await testDb.insert(schema.userSettings)
        .values({ userId, settings: JSON.stringify(document), updatedAt: new Date(0) }).run()
    }

    it('gives a person with no settings yet the browser’s zone, not the server’s, and marks it settled', async () => {
      const settings = await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')

      expect(settings).toMatchObject({ timezone: 'Europe/Berlin', timezoneInitialized: true })
      expect(await getUserSettings('u1')).toEqual(settings)
    })

    it('replaces the server’s own zone that a first read saved', async () => {
      expect(await getUserSettings('u1')).toMatchObject({ timezone: 'UTC', timezoneInitialized: false })

      const settings = await initializeTimezoneFromBrowser('u1', 'America/New_York')

      expect(settings).toMatchObject({ timezone: 'America/New_York', timezoneInitialized: true })
      expect(await getUserSettings('u1')).toEqual(settings)
    })

    it('happens once: a second browser in another zone moves nothing and writes nothing', async () => {
      await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')
      const before = await testDb.select().from(schema.userSettings).all()

      expect((await initializeTimezoneFromBrowser('u1', 'America/New_York')).timezone).toBe('Europe/Berlin')
      expect(await testDb.select().from(schema.userSettings).all()).toEqual(before)
    })

    it('settles a zone that is already the browser’s, so a later browser elsewhere does not move it', async () => {
      await getUserSettings('u1')

      expect(await initializeTimezoneFromBrowser('u1', 'UTC')).toMatchObject({ timezone: 'UTC', timezoneInitialized: true })
      expect((await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')).timezone).toBe('UTC')
    })

    it('keeps a zone the person chose in Settings, and writes nothing', async () => {
      expect(await updateUserSettings('u1', { timezone: 'Asia/Tokyo' })).toMatchObject({ timezoneInitialized: true })
      const before = await testDb.select().from(schema.userSettings).all()

      const settings = await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')

      expect(settings.timezone).toBe('Asia/Tokyo')
      expect(await testDb.select().from(schema.userSettings).all()).toEqual(before)
    })

    it('keeps a choice of the server’s own zone', async () => {
      await updateUserSettings('u1', { timezone: 'UTC' })

      expect((await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')).timezone).toBe('UTC')
    })

    it('is not settled by a write that names no zone, and keeps the rest of the document', async () => {
      expect((await updateUserSettings('u1', { theme: 'dark' })).timezoneInitialized).toBe(false)

      const settings = await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')

      expect(settings).toEqual({
        ...getDefaultUserSettings(),
        theme: 'dark',
        timezone: 'Europe/Berlin',
        timezoneInitialized: true,
      })
    })

    it('does not undo a choice the person makes at the same moment', async () => {
      await getUserSettings('u1')

      await Promise.all([
        updateUserSettings('u1', { timezone: 'Asia/Tokyo' }),
        initializeTimezoneFromBrowser('u1', 'Europe/Berlin'),
      ])

      expect((await getUserSettings('u1')).timezone).toBe('Asia/Tokyo')
    })

    describe('for a document stored before the flag', () => {
      it('reads the missing flag as not settled', async () => {
        await storeDocumentWithoutTheFlag('u1', 'UTC')

        expect((await getUserSettings('u1')).timezoneInitialized).toBe(false)
      })

      it('replaces a zone that is only the server’s own', async () => {
        await storeDocumentWithoutTheFlag('u1', 'UTC')

        expect(await initializeTimezoneFromBrowser('u1', 'America/New_York'))
          .toMatchObject({ timezone: 'America/New_York', timezoneInitialized: true })
      })

      it('fills in a zone that is missing', async () => {
        await storeDocumentWithoutTheFlag('u1', undefined)

        expect(await initializeTimezoneFromBrowser('u1', 'Asia/Tokyo'))
          .toMatchObject({ timezone: 'Asia/Tokyo', timezoneInitialized: true })
      })

      it('keeps any other zone, and settles it so the guess is made once', async () => {
        await storeDocumentWithoutTheFlag('u1', 'Asia/Tokyo')

        expect(await initializeTimezoneFromBrowser('u1', 'Europe/Berlin'))
          .toMatchObject({ timezone: 'Asia/Tokyo', timezoneInitialized: true })
        // Settled: the server moving to that zone later does not reopen it.
        vi.restoreAllMocks()
        serverRunsIn('Asia/Tokyo')
        expect((await initializeTimezoneFromBrowser('u1', 'Europe/Berlin')).timezone).toBe('Asia/Tokyo')
      })
    })
  })

  describe('browserTimezoneReportSchema', () => {
    it('takes the IANA zones the runtime knows', () => {
      for (const timezone of ['Europe/Berlin', 'America/Argentina/Buenos_Aires', 'UTC', 'Asia/Calcutta']) {
        expect(browserTimezoneReportSchema.safeParse({ timezone }).success, timezone).toBe(true)
      }
    })

    it('refuses anything else', () => {
      for (const body of [{ timezone: 'Mars/Olympus_Mons' }, { timezone: '+01:00' }, { timezone: '-08:00' }, { timezone: '' }, { timezone: 42 }, {}, null, 'Europe/Berlin']) {
        expect(browserTimezoneReportSchema.safeParse(body).success, JSON.stringify(body)).toBe(false)
      }
    })
  })
})
