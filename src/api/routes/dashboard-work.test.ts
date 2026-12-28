// @libsql-must-pass
/**
 * The dashboard work routes against a real database and the real role guards:
 * who may read what is pinned to a dashboard, that a read closes work whose
 * turn end the host missed, and that what a person has seen is theirs alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import * as schema from '@shared/lib/db/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

let handle: TestDatabase
let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

let authMode = true
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => authMode }))

const users: Record<string, { id: string }> = {
  owner: { id: 'owner' },
  member: { id: 'member' },
  viewer: { id: 'viewer' },
  viewer2: { id: 'viewer2' },
  outsider: { id: 'outsider' },
}
vi.mock('@shared/lib/auth/index', () => ({
  getAuth: () => ({
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const user = users[headers.get('x-test-user') ?? '']
        return { response: user ? { user, session: { id: `session-${user.id}`, userId: user.id } } : null, headers: new Headers() }
      },
    },
  }),
}))

const mocks = vi.hoisted(() => ({
  published: [] as Array<Record<string, unknown>>,
  captured: [] as Array<{ error: unknown; context: unknown }>,
}))
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: (event: Record<string, unknown>) => mocks.published.push(event) } }))
vi.mock('@shared/lib/error-reporting', () => ({
  captureException: (error: unknown, context: unknown) => { mocks.captured.push({ error, context }) },
}))

import { Authenticated, ResolveAgent } from '../middleware/auth'
import { registerDashboardWorkRoutes } from './dashboard-work'
import { dashboardCommentSent } from '@shared/lib/dashboard-work/lifecycle'

const AGENT = 'a1b2c3d4e5'
const WORK = `/agents/${AGENT}/dashboards/revenue/work`
const REF = { agentSlug: AGENT, dashboardSlug: 'revenue' }
const ANCHOR = { selector: '#chart', fx: 0.25, fy: 0.5, route: '/', text: 'Weekly bookings' }
const CHANGED = { type: 'dashboard_work_changed', agentSlug: AGENT, dashboardSlug: 'revenue' }

/** What the fake agent says is running. */
let activeSessionIds: string[]
const readLive = vi.fn(async () => ({ activeSessionIds }))

function app(): Hono {
  const api = new Hono()
  api.use('*', Authenticated())
  api.use('/agents/:id/*', ResolveAgent())
  // The catalog's reference reaches a real actor; the routes need only this read of it.
  api.use('/agents/:id/*', async (c, next) => {
    c.set('agentRecord' as never, { slug: AGENT, name: 'Revenue Analyst', live: readLive } as never)
    return next()
  })
  const agents = new Hono()
  registerDashboardWorkRoutes(agents)
  api.route('/agents', agents)
  return api
}

function call(method: 'GET' | 'POST', path: string, user: string | null, body?: unknown) {
  return app().request(path, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function listed(user: string | null) {
  const res = await call('GET', WORK, user)
  expect(res.status).toBe(200)
  return (await res.json()) as { seenThrough: number; work: Array<{ kind: string; status: string; sessionId: string | null }> }
}

/** A member's comment at an element, with its session running. */
async function commentAtWork(sessionId: string): Promise<void> {
  activeSessionIds.push(sessionId)
  await dashboardCommentSent(REF, { userId: 'member', anchor: ANCHOR, sessionId })
}

beforeEach(async () => {
  authMode = true
  readLive.mockClear()
  activeSessionIds = []
  for (const list of [mocks.published, mocks.captured]) list.length = 0
  handle = await createTestDatabase()
  testDb = handle.db
  await testDb.insert(schema.agents).values([{ slug: AGENT, name: 'Revenue Analyst', createdAt: new Date(0), runtime: 'local' }]).run()
  await testDb.insert(schema.user).values(Object.values(users).map(({ id }) => ({ id, name: `${id} name`, email: `${id}@example.test` }))).run()
  await testDb.insert(schema.agentAcl).values([
    { id: 'acl-0', userId: 'owner', agentSlug: AGENT, role: 'owner', createdAt: new Date(0) },
    { id: 'acl-1', userId: 'member', agentSlug: AGENT, role: 'user', createdAt: new Date(0) },
    { id: 'acl-2', userId: 'viewer', agentSlug: AGENT, role: 'viewer', createdAt: new Date(0) },
    { id: 'acl-3', userId: 'viewer2', agentSlug: AGENT, role: 'viewer', createdAt: new Date(0) },
  ]).run()
})

afterEach(async () => {
  await handle.close()
})

describe('who may reach the routes', () => {
  it('answers 401 without a session and 403 for someone with no role on the agent', async () => {
    const routes: Array<['GET' | 'POST', string, unknown?]> = [
      ['GET', WORK],
      ['POST', `${WORK}/seen`, { through: 1 }],
    ]
    for (const [method, path, body] of routes) {
      expect((await call(method, path, null, body)).status, `${method} ${path} signed out`).toBe(401)
      expect((await call(method, path, 'outsider', body)).status, `${method} ${path} non-member`).toBe(403)
    }
  })

  it('refuses a dashboard slug that is not one', async () => {
    expect((await call('GET', `/agents/${AGENT}/dashboards/Not%20A%20Slug/work`, 'owner')).status).toBe(400)
    expect((await call('POST', `/agents/${AGENT}/dashboards/Not%20A%20Slug/work/seen`, 'owner', { through: 1 })).status).toBe(400)
  })
})

describe('reading', () => {
  it('reads a dashboard with nothing at work without asking what is running, and writes nothing', async () => {
    const update = vi.spyOn(testDb, 'update')
    expect((await listed('viewer')).work).toEqual([])
    expect(readLive).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('shows everyone on the agent where the agent is at work on a comment', async () => {
    await commentAtWork('their-session')
    for (const user of ['viewer', 'member', 'owner']) {
      expect((await listed(user)).work, user).toMatchObject([{ kind: 'comment', status: 'approved', sessionId: 'their-session' }])
    }
    expect(mocks.published).toEqual([CHANGED])
  })

  it('turns work whose session is no longer running to done, once, and tells open dashboards', async () => {
    await commentAtWork('session-1')
    const update = vi.spyOn(testDb, 'update')
    expect((await listed('viewer')).work[0].status).toBe('approved')
    expect(update).not.toHaveBeenCalled()
    mocks.published.length = 0
    activeSessionIds = []
    expect((await listed('viewer2')).work).toMatchObject([{ sessionId: 'session-1', status: 'done' }])
    expect(mocks.published).toEqual([CHANGED])
    // Read again: nothing more to close, nobody told twice.
    await listed('viewer')
    expect(mocks.published).toHaveLength(1)
  })

  it('remembers per account how far a person has seen, and tells nobody', async () => {
    expect((await listed('viewer')).seenThrough).toBe(0)
    const through = Date.now() - 1000
    expect((await call('POST', `${WORK}/seen`, 'viewer', { through })).status).toBe(204)
    expect((await listed('viewer')).seenThrough).toBe(through)
    expect((await listed('viewer2')).seenThrough).toBe(0)
    expect(mocks.published).toEqual([])
    expect((await call('POST', `${WORK}/seen`, 'viewer', { through: 'yesterday' })).status).toBe(400)
  })
})

describe('a comment\'s place', () => {
  it('does not fail the comment when its place cannot be stored: the failure is reported with ids only', async () => {
    await handle.close()
    await expect(dashboardCommentSent(REF, { userId: 'member', anchor: ANCHOR, sessionId: 's' })).resolves.toBeUndefined()
    expect(mocks.captured[0].context).toEqual({ tags: { service: 'dashboard-work', operation: 'comment-sent' }, extra: { agentId: AGENT, dashboardSlug: 'revenue' } })
    handle = await createTestDatabase()
    testDb = handle.db
  })
})

describe('without sign-in (the desktop app)', () => {
  it('shows the one local person where their comment points', async () => {
    authMode = false
    activeSessionIds.push('s')
    await dashboardCommentSent(REF, { userId: 'local', anchor: ANCHOR, sessionId: 's' })
    expect((await listed(null)).work).toMatchObject([{ kind: 'comment', status: 'approved', sessionId: 's' }])
  })
})
