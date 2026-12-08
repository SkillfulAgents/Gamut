// @libsql-must-pass
/**
 * Who gets which color, through the real Better Auth and the real database:
 * a sign-up is given the least-used color in the INSERT that makes its row,
 * and someone invited before they joined keeps the color their invited row
 * was given.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import type { AppDatabase } from '../db/drivers/types'
import { user } from '../db/schema'
import { DEFAULT_PERSON_COLOR, PERSON_COLORS, type PersonColor } from '../person-color'

let handle: TestDatabase
let testDb: AppDatabase
const authSettings = vi.hoisted(() => ({
  requireAdminApproval: false, maxConcurrentSessions: 12, allowLocalAuth: true, passwordMinLength: 8, passwordMaxLength: 128,
  passwordRequireComplexity: false, signupMode: 'open' as const,
}))

vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('@shared/lib/config/settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('@shared/lib/config/settings')>(),
  getSettings: () => ({ auth: authSettings, teamBrain: { agentSlug: 'team-brain' } }),
  getTeamBrain: async () => ({ agentSlug: 'team-brain' }),
}))

import { resetAuth } from './index'
import { handleAuthRequest } from './handler'
import { authEnforcementMiddleware } from '../../../api/middleware/auth-enforcement'
import { leastUsedPersonColor } from './person-color-assignment'

const BASE = 'http://localhost:47892'
// The sign-up route as the app mounts it: enforcement, then Better Auth.
const app = new Hono()
app.use('/api/auth/*', authEnforcementMiddleware)
app.on(['POST', 'GET'], '/api/auth/*', (c) => handleAuthRequest(c.req.raw))

async function signUp(name: string): Promise<PersonColor | undefined> {
  const email = `${name.toLowerCase()}@example.com`
  const res = await app.request(`${BASE}/api/auth/sign-up/email`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ name, email, password: 'Password123!' }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return (await testDb.select({ color: user.avatarColor }).from(user).where(eq(user.email, email)).get())?.color
}

/** A user row made the way the invited path makes one: the color chosen by the INSERT. */
async function insertWithAssignedColor(id: string, values: Partial<typeof user.$inferInsert> = {}): Promise<PersonColor> {
  const now = new Date()
  await testDb.insert(user).values({ id, name: id, email: `${id}@example.com`, createdAt: now, updatedAt: now, avatarColor: leastUsedPersonColor(), ...values }).run()
  return (await testDb.select({ color: user.avatarColor }).from(user).where(eq(user.id, id)).get())!.color
}

beforeEach(async () => {
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('BETTER_AUTH_SECRET', 'person-color-test-secret-0123456789abcdef0123456789')
  vi.stubEnv('TRUSTED_ORIGINS', BASE)
  handle = await createTestDatabase()
  testDb = handle.db
  resetAuth()
})

afterEach(async () => {
  resetAuth()
  await handle?.close()
  vi.unstubAllEnvs()
})

describe('the color a new user row is given', () => {
  it('follows the hand-out order while every color is unused, then starts again', async () => {
    const given: PersonColor[] = []
    for (let i = 0; i < PERSON_COLORS.length + 2; i++) given.push(await insertWithAssignedColor(`person-${i}`))
    expect(given).toEqual([...PERSON_COLORS, PERSON_COLORS[0], PERSON_COLORS[1]])
  })

  it('is the least-used one, counting what existing accounts hold', async () => {
    const now = new Date()
    // Blue twice, orange once, nothing else: green is the first unused.
    await testDb.insert(user).values([
      { id: 'a', name: 'a', email: 'a@example.com', avatarColor: 'tonal-blue', createdAt: now, updatedAt: now },
      { id: 'b', name: 'b', email: 'b@example.com', avatarColor: 'tonal-blue', createdAt: now, updatedAt: now },
      { id: 'c', name: 'c', email: 'c@example.com', avatarColor: 'tonal-orange', createdAt: now, updatedAt: now },
    ]).run()
    expect(await insertWithAssignedColor('d')).toBe('tonal-green')
  })

  it('counts an invited person, who holds a color before they have an account', async () => {
    expect(await insertWithAssignedColor('invited', { status: 'invited' })).toBe(PERSON_COLORS[0])
    expect(await insertWithAssignedColor('next')).toBe(PERSON_COLORS[1])
  })
})

describe('every path that makes a user row', () => {
  it('passes the assignment, so no account is left on the default by an oversight', async () => {
    // A row inserted without it silently takes the column's default, and looks like anyone given
    // that color on purpose. This finds a new insert that forgot.
    const { readdirSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const root = join(__dirname, '../../..')
    const inserts = (readdirSync(root, { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|\/testing\/|data-migrations\//.test(file))
      .filter((file) => /\.insert\((schema\.)?user\)/.test(readFileSync(join(root, file), 'utf8')))
    expect(inserts.sort()).toEqual(['api/routes/admin-users.ts', 'shared/lib/team-directory/invited-users.ts'])
    for (const file of inserts) expect(readFileSync(join(root, file), 'utf8'), file).toContain('avatarColor: leastUsedPersonColor()')
  })
})

describe('signing up', () => {
  it('gives each new account the next color in the same INSERT that makes it', async () => {
    expect(await signUp('Ada')).toBe(PERSON_COLORS[0])
    expect(await signUp('Grace')).toBe(PERSON_COLORS[1])
    expect(await signUp('Edsger')).toBe(PERSON_COLORS[2])
  })

  it('carries the color on the session, for whoever draws the signed-in person', async () => {
    const res = await app.request(`${BASE}/api/auth/sign-up/email`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', password: 'Password123!' }),
    })
    const cookie = res.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
    const session = await (await handleAuthRequest(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie, origin: BASE } }))).json() as { user: { avatarColor?: string } }
    expect(session.user.avatarColor).toBe(PERSON_COLORS[0])
  })

  it('ignores a color sent by the person signing up', async () => {
    const res = await app.request(`${BASE}/api/auth/sign-up/email`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', password: 'Password123!', avatarColor: 'tonal-red' }),
    })
    const stored = (await testDb.select({ color: user.avatarColor }).from(user).where(eq(user.email, 'ada@example.com')).get())?.color
    // Refused outright or accepted without it: either way the color is the assigned one, never theirs.
    if (res.status === 200) expect(stored).toBe(PERSON_COLORS[0])
    else expect(stored).toBeUndefined()
  })

  it('keeps the color of someone who was invited before they joined', async () => {
    const now = new Date()
    await testDb.insert(user).values({
      id: 'invited-ada', name: 'Ada (from Slack)', email: 'ada@example.com', emailVerified: false, role: 'user', status: 'invited',
      avatarColor: 'tonal-pink', createdAt: now, updatedAt: now,
    }).run()
    expect(await signUp('Ada')).toBe('tonal-pink')
    expect((await testDb.select().from(user).all()).map((row) => row.status)).toEqual(['active'])
  })

  it('never leaves a new account on the default by accident', async () => {
    // The default is also the last color handed out, so the first eleven sign-ups must not be it.
    for (let i = 0; i < PERSON_COLORS.length - 1; i++) expect(await signUp(`Person${i}`)).not.toBe(DEFAULT_PERSON_COLOR)
  })
})
