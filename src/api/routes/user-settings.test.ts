// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

const state = vi.hoisted(() => ({ db: null as TestDatabase['db'] | null }))

vi.mock('@shared/lib/db', () => ({ get db() { return state.db } }))
vi.mock('@shared/lib/auth/config', () => ({
  getCurrentUserId: (c: Context) => (c.get('user' as never) as { id: string }).id,
}))
vi.mock('../middleware/auth', () => ({
  Authenticated: (): MiddlewareHandler => async (c, next) => {
    const id = c.req.header('Test-User')
    if (!id) return c.json({ error: 'Unauthorized' }, 401)
    c.set('user' as never, { id } as never)
    return next()
  },
}))

import userSettingsRouter from './user-settings'
import { getUserSettings, updateUserSettings } from '@shared/lib/services/user-settings-service'

let handle: TestDatabase
const app = new Hono().route('/api/user-settings', userSettingsRouter)

function reportBrowserTimezone(body: string, user: string | null = 'u1'): Promise<Response> {
  return Promise.resolve(app.request('/api/user-settings/browser-timezone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(user ? { 'Test-User': user } : {}) },
    body,
  }))
}

describe('POST /api/user-settings/browser-timezone', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    state.db = handle.db
    // The server runs in UTC, as a Cloud one does.
    const resolved = Intl.DateTimeFormat().resolvedOptions()
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...resolved, timeZone: 'UTC' })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await handle.close()
  })

  it('saves the browser’s zone for a person who has not chosen one, and answers as GET does', async () => {
    const res = await reportBrowserTimezone(JSON.stringify({ timezone: 'Europe/Berlin' }))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ timezone: 'Europe/Berlin', timezoneInitialized: true })
    expect((await getUserSettings('u1')).timezone).toBe('Europe/Berlin')
    const read = await app.request('/api/user-settings', { headers: { 'Test-User': 'u1' } })
    expect(await read.json()).toEqual(body)
  })

  it('answers the stored zone, unchanged, for a person who chose one', async () => {
    await updateUserSettings('u1', { timezone: 'Asia/Tokyo' })

    const res = await reportBrowserTimezone(JSON.stringify({ timezone: 'Europe/Berlin' }))

    expect(res.status).toBe(200)
    expect((await res.json()).timezone).toBe('Asia/Tokyo')
    expect((await getUserSettings('u1')).timezone).toBe('Asia/Tokyo')
  })

  it('touches only the caller’s settings', async () => {
    await reportBrowserTimezone(JSON.stringify({ timezone: 'Europe/Berlin' }), 'u1')

    expect(await getUserSettings('u2')).toMatchObject({ timezone: 'UTC', timezoneInitialized: false })
  })

  it('tells a browser through GET whether it still has a zone to report', async () => {
    const read = () => app.request('/api/user-settings', { headers: { 'Test-User': 'u1' } })

    expect((await (await read()).json()).timezoneInitialized).toBe(false)
    await reportBrowserTimezone(JSON.stringify({ timezone: 'UTC' }))
    expect((await (await read()).json()).timezoneInitialized).toBe(true)
  })

  it('counts a zone chosen through PUT as settled', async () => {
    const res = await app.request('/api/user-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Test-User': 'u1' },
      body: JSON.stringify({ timezone: 'Asia/Tokyo' }),
    })

    expect(await res.json()).toMatchObject({ timezone: 'Asia/Tokyo', timezoneInitialized: true })
  })

  it.each([
    ['a zone the runtime does not know', JSON.stringify({ timezone: 'Mars/Olympus_Mons' })],
    ['an empty zone', JSON.stringify({ timezone: '' })],
    ['a zone that is not a string', JSON.stringify({ timezone: 42 })],
    ['a body with no zone', JSON.stringify({})],
    ['a body that is not an object', JSON.stringify('Europe/Berlin')],
    ['a body that is not JSON', '{not json'],
    ['an empty body', ''],
  ])('refuses %s with 400 and saves nothing', async (_what, body) => {
    const res = await reportBrowserTimezone(body)

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid time zone' })
    expect(await getUserSettings('u1')).toMatchObject({ timezone: 'UTC', timezoneInitialized: false })
  })

  it('needs a signed-in person', async () => {
    const res = await reportBrowserTimezone(JSON.stringify({ timezone: 'Europe/Berlin' }), null)

    expect(res.status).toBe(401)
  })
})
