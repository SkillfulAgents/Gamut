// @libsql-must-pass
/**
 * The dashboard request routes against a real database and the real role
 * guards: who may read, raise, decide and withdraw, and that an approval
 * starts exactly one session, in the approver's name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type Context } from 'hono'
import * as schema from '@shared/lib/db/schema'
import { DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON } from '@shared/lib/dashboard-requests/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

let handle: TestDatabase
let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

let authMode = true
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => authMode }))

const users: Record<string, { id: string; role?: string }> = {
  owner: { id: 'owner' },
  member: { id: 'member' },
  viewer: { id: 'viewer' },
  viewer2: { id: 'viewer2' },
  outsider: { id: 'outsider' },
  admin: { id: 'admin', role: 'admin' },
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
  notified: [] as Array<Record<string, unknown>>,
  published: [] as Array<Record<string, unknown>>,
  tracked: [] as Array<[string, Record<string, unknown>]>,
  captured: [] as Array<{ error: unknown; context: unknown }>,
  failNotifying: { on: false },
}))
vi.mock('@shared/lib/notifications/notification-manager', () => ({
  notificationManager: {
    triggerDashboardRequest: async (params: Record<string, unknown>) => {
      if (mocks.failNotifying.on) throw new Error('notifications are down')
      mocks.notified.push(params)
    },
  },
}))
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: (event: Record<string, unknown>) => mocks.published.push(event) } }))
vi.mock('@shared/lib/analytics/server-analytics', () => ({
  trackServerEvent: (event: string, properties: Record<string, unknown>) => mocks.tracked.push([event, properties]),
}))
vi.mock('@shared/lib/services/agent-service', () => ({ getAgentRecord: async () => ({ name: 'Revenue Analyst' }) }))
vi.mock('@shared/lib/error-reporting', () => ({
  captureException: (error: unknown, context: unknown) => { mocks.captured.push({ error, context }) },
}))

import { Authenticated, ResolveAgent } from '../middleware/auth'
import { getCurrentUserId } from '@shared/lib/auth/config'
import { registerDashboardRequestRoutes } from './dashboard-requests'
import { eq } from 'drizzle-orm'
import { approveDashboardRequest, markDashboardChange } from '@shared/lib/dashboard-requests/service'
import { dashboardWorkEnded, memberLeftAgent } from '@shared/lib/dashboard-requests/lifecycle'

const AGENT = 'a1b2c3d4e5'
const BASE = `/agents/${AGENT}/dashboards/revenue/requests`
const ANCHOR = { selector: '#chart', fx: 0.25, fy: 0.5, route: '/', tag: 'div#chart', text: 'Weekly bookings' }
const SECRET_TEXT = 'Split each bar by region please'

/** What the fake agent says is running, and the sessions it has. */
let activeSessionIds: string[]
const readLive = vi.fn(async () => ({ activeSessionIds }))
let sessions: Set<string>
/** Who started a session, where that was recorded. */
let sessionStarters: Map<string, string>
/** Every session the routes started: who for, and with what first message. */
let started: Array<{ userId: string; message: string }>
let startSession: (c: Context, message: string) => Promise<Response>

function app(): Hono {
  const api = new Hono()
  api.use('*', Authenticated())
  api.use('/agents/:id/*', ResolveAgent())
  // The catalog's reference reaches a real actor; the routes need only these two reads of it.
  api.use('/agents/:id/*', async (c, next) => {
    c.set('agentRecord' as never, {
      slug: AGENT,
      name: 'Revenue Analyst',
      live: readLive,
      sessions: {
        get: async (id: string) => (sessions.has(id) ? { id } : null),
        metadata: async (id: string) => (sessions.has(id) ? { createdByUserId: sessionStarters.get(id) } : null),
      },
    } as never)
    return next()
  })
  const agents = new Hono()
  registerDashboardRequestRoutes(agents, { startSession: (c, message) => startSession(c, message) })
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

async function raise(user = 'viewer', body = SECRET_TEXT): Promise<string> {
  const res = await call('POST', BASE, user, { anchor: ANCHOR, body })
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: string }).id
}

async function listed(user: string) {
  const res = await call('GET', BASE, user)
  expect(res.status).toBe(200)
  return (await res.json()) as { canDecide: boolean; requests: Array<{ id: string; status: string; kind: string; sessionId: string | null; mine: boolean; body: string; declineReason: string | null }> }
}

beforeEach(async () => {
  authMode = true
  readLive.mockClear()
  activeSessionIds = []
  sessions = new Set()
  sessionStarters = new Map()
  started = []
  startSession = async (c, message) => {
    const id = `session-${started.length + 1}`
    started.push({ userId: getCurrentUserId(c), message })
    sessions.add(id)
    activeSessionIds.push(id)
    return c.json({ id }, 201)
  }
  for (const list of [mocks.notified, mocks.published, mocks.tracked, mocks.captured]) list.length = 0
  mocks.failNotifying.on = false
  handle = await createTestDatabase()
  testDb = handle.db
  await testDb.insert(schema.agents).values([{ slug: AGENT, name: 'Revenue Analyst', createdAt: new Date(0), runtime: 'local' }]).run()
  await testDb.insert(schema.user).values([
    ...Object.values(users).map(({ id }) => ({ id, name: `${id} name`, email: `${id}@example.test` })),
    { id: 'invited-owner', name: 'Invited', email: 'invited@example.test', status: 'invited' as const },
  ]).run()
  await testDb.insert(schema.agentAcl).values([
    { id: 'acl-0', userId: 'owner', agentSlug: AGENT, role: 'owner', createdAt: new Date(0) },
    { id: 'acl-1', userId: 'member', agentSlug: AGENT, role: 'user', createdAt: new Date(0) },
    { id: 'acl-2', userId: 'viewer', agentSlug: AGENT, role: 'viewer', createdAt: new Date(0) },
    { id: 'acl-3', userId: 'viewer2', agentSlug: AGENT, role: 'viewer', createdAt: new Date(0) },
    { id: 'acl-4', userId: 'invited-owner', agentSlug: AGENT, role: 'owner', createdAt: new Date(0) },
  ]).run()
})

afterEach(async () => {
  await handle.close()
})

describe('who may reach the routes', () => {
  it('answers 401 without a session and 403 for someone with no role on the agent, on every route', async () => {
    const id = await raise()
    const routes: Array<['GET' | 'POST', string, unknown?]> = [
      ['GET', BASE],
      ['POST', BASE, { anchor: ANCHOR, body: 'x' }],
      ['POST', `${BASE}/${id}/decision`, { decision: 'approve' }],
      ['POST', `${BASE}/${id}/withdraw`],
    ]
    for (const [method, path, body] of routes) {
      expect((await call(method, path, null, body)).status, `${method} ${path} signed out`).toBe(401)
      expect((await call(method, path, 'outsider', body)).status, `${method} ${path} non-member`).toBe(403)
    }
    expect((await listed('owner')).requests[0].status).toBe('pending')
    expect(started).toEqual([])
  })

  it('refuses a dashboard slug that is not one', async () => {
    expect((await call('GET', `/agents/${AGENT}/dashboards/Not%20A%20Slug/requests`, 'owner')).status).toBe(400)
  })
})

describe('raising', () => {
  it('stores a Viewer\'s request as pending, starts nothing, and tells the Owners who have joined', async () => {
    const id = await raise()
    expect(started).toEqual([])
    const { requests, canDecide } = await listed('viewer')
    expect(canDecide).toBe(false)
    expect(requests).toMatchObject([{ id, kind: 'request', status: 'pending', mine: true, sessionId: null, body: SECRET_TEXT }])
    expect(mocks.notified).toMatchObject([{
      agentSlug: AGENT, dashboardSlug: 'revenue', requestId: id, recipientUserIds: ['owner'],
      title: "viewer name requested a change on one of Revenue Analyst's dashboards", body: SECRET_TEXT,
    }])
    expect(mocks.published).toContainEqual({ type: 'dashboard_requests_changed', agentSlug: AGENT, dashboardSlug: 'revenue' })
    expect(mocks.tracked).toEqual([['dashboard_request_raised', {}]])
  })

  it('refuses a Viewer\'s request with no words or no anchor', async () => {
    expect((await call('POST', BASE, 'viewer', { anchor: ANCHOR, body: '   ' })).status).toBe(400)
    expect((await call('POST', BASE, 'viewer', { body: 'x' })).status).toBe(400)
    expect((await call('POST', BASE, 'viewer', { anchor: { ...ANCHOR, fy: -1 }, body: 'x' })).status).toBe(400)
    // A Viewer cannot pin a session either: that body is not a request.
    expect((await call('POST', BASE, 'viewer', { anchor: ANCHOR, sessionId: 's' })).status).toBe(400)
    expect((await listed('owner')).requests).toEqual([])
  })

  it('answers 429 once a Viewer has the limit waiting, tells nobody about the refused one, and leaves another Viewer free to ask', async () => {
    for (let i = 0; i < DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON; i++) await raise()
    mocks.notified.length = 0
    mocks.tracked.length = 0
    const refused = await call('POST', BASE, 'viewer', { anchor: ANCHOR, body: 'one more' })
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ error: `You have ${DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON} requests waiting on this agent. Withdraw one, or wait for the owner to decide.` })
    expect(mocks.notified).toEqual([])
    expect(mocks.tracked).toEqual([])
    expect((await listed('owner')).requests).toHaveLength(DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON)
    await raise('viewer2')
  })

  it.each(['member', 'owner', 'admin'])('records where a %s\'s comment points without storing words, asking anyone or starting a session', async (user) => {
    sessions.add('their-session')
    sessionStarters.set('their-session', user)
    activeSessionIds.push('their-session')
    const res = await call('POST', BASE, user, { anchor: ANCHOR, sessionId: 'their-session' })
    expect(res.status).toBe(201)
    expect((await listed('viewer')).requests).toMatchObject([{ kind: 'comment', status: 'approved', sessionId: 'their-session', body: '' }])
    expect(started).toEqual([])
    expect(mocks.notified).toEqual([])
    expect(mocks.tracked).toEqual([])
  })

  it('does not let someone who can instruct the agent raise a request that waits, or pin a session the agent does not have', async () => {
    expect((await call('POST', BASE, 'member', { anchor: ANCHOR, body: 'a request' })).status).toBe(400)
    expect((await call('POST', BASE, 'member', { anchor: ANCHOR, sessionId: 'unknown' })).status).toBe(404)
    expect((await listed('owner')).requests).toEqual([])
  })

  it('does not let someone pin a session another person started, or one with no starter recorded', async () => {
    sessions.add('owners-session').add('scheduled-run')
    sessionStarters.set('owners-session', 'owner')
    for (const sessionId of ['owners-session', 'scheduled-run']) {
      const res = await call('POST', BASE, 'member', { anchor: ANCHOR, sessionId })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'Session not found' })
    }
    expect((await listed('owner')).requests).toEqual([])
  })
})

describe('deciding', () => {
  it.each(['approve', 'decline'] as const)('closes a request instead of taking a %s once its requester has no role on the agent', async (decision) => {
    const id = await raise()
    const other = await raise('viewer', 'a second one')
    await testDb.delete(schema.agentAcl).where(eq(schema.agentAcl.userId, 'viewer')).run()
    mocks.notified.length = 0
    const res = await call('POST', `${BASE}/${id}/decision`, 'owner', { decision })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'The person who asked no longer has access to this agent, so their request was closed.' })
    expect(started).toEqual([])
    expect(mocks.notified).toEqual([])
    const rows = await testDb.select().from(schema.dashboardRequests).all()
    expect(rows.map((row) => [row.id, row.status]).sort()).toEqual([[id, 'withdrawn'], [other, 'withdrawn']].sort())
    expect((await listed('owner')).requests).toEqual([])
  })

  it.each(['viewer', 'viewer2', 'member'])('does not let a %s decide', async (user) => {
    const id = await raise()
    expect((await call('POST', `${BASE}/${id}/decision`, user, { decision: 'approve' })).status).toBe(403)
    expect((await call('POST', `${BASE}/${id}/decision`, user, { decision: 'decline' })).status).toBe(403)
    expect((await listed('owner')).requests[0].status).toBe('pending')
    expect(started).toEqual([])
  })

  it('on approval starts one session in the Owner\'s name, carrying the Viewer\'s words as a quotation, and tells the Viewer', async () => {
    const id = await raise()
    mocks.notified.length = 0
    const res = await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'approved', sessionId: 'session-1' })
    expect(started).toHaveLength(1)
    expect(started[0].userId).toBe('owner')
    expect(started[0].message).toContain(`> ${SECRET_TEXT}`)
    expect(started[0].message).toContain('viewer name, who can view this dashboard but cannot instruct you')
    expect(started[0].message).toContain('CSS selector `#chart`')
    expect((await listed('viewer2')).requests).toMatchObject([{ id, status: 'approved', sessionId: 'session-1' }])
    expect(mocks.notified).toMatchObject([{ requestId: id, recipientUserIds: ['viewer'], sessionId: 'session-1', title: 'owner name approved your request' }])
    expect(mocks.tracked).toContainEqual(['dashboard_request_approved', {}])
  })

  it('lets an instance admin decide as an owner', async () => {
    const id = await raise()
    expect((await call('POST', `${BASE}/${id}/decision`, 'admin', { decision: 'approve' })).status).toBe(200)
    expect(started.map((s) => s.userId)).toEqual(['admin'])
    expect((await listed('admin')).canDecide).toBe(true)
  })

  it('starts one session when two approvals arrive at once', async () => {
    const id = await raise()
    const results = await Promise.all([
      call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' }),
      call('POST', `${BASE}/${id}/decision`, 'admin', { decision: 'approve' }),
    ])
    expect(results.map((res) => res.status).sort()).toEqual([200, 409])
    expect(started).toHaveLength(1)
    // And a third, later, changes nothing.
    expect((await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })).status).toBe(409)
    expect(started).toHaveLength(1)
  })

  it('puts the request back to wait when the session cannot be started, with the session route\'s own answer', async () => {
    const id = await raise()
    startSession = async (c) => c.json({ error: 'No model is configured' }, 400)
    const refused = await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'No model is configured' })
    expect((await listed('owner')).requests[0]).toMatchObject({ status: 'pending', sessionId: null })

    startSession = async () => { throw new Error('container failed') }
    expect((await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })).status).toBe(500)
    expect((await listed('owner')).requests[0].status).toBe('pending')
    expect(mocks.tracked).not.toContainEqual(['dashboard_request_approved', {}])
  })

  it('declines with a reason and without one; the Viewer is told and no session starts', async () => {
    const withReason = await raise('viewer', 'one')
    const without = await raise('viewer', 'two')
    mocks.notified.length = 0
    expect((await call('POST', `${BASE}/${withReason}/decision`, 'owner', { decision: 'decline', reason: 'Regions are on the next page' })).status).toBe(200)
    expect((await call('POST', `${BASE}/${without}/decision`, 'owner', { decision: 'decline' })).status).toBe(200)
    expect(started).toEqual([])
    const byId = new Map((await listed('viewer')).requests.map((r) => [r.id, r]))
    expect(byId.get(withReason)).toMatchObject({ status: 'declined', declineReason: 'Regions are on the next page' })
    expect(byId.get(without)).toMatchObject({ status: 'declined', declineReason: null })
    expect(mocks.notified).toMatchObject([
      { requestId: withReason, recipientUserIds: ['viewer'], title: 'owner name declined your request', body: 'Regions are on the next page' },
      { requestId: without, recipientUserIds: ['viewer'], body: 'Your request to Revenue Analyst was declined.' },
    ])
    expect(mocks.tracked).toContainEqual(['dashboard_request_declined', { withReason: true }])
    expect(mocks.tracked).toContainEqual(['dashboard_request_declined', { withReason: false }])
    expect((await call('POST', `${BASE}/${without}/decision`, 'owner', { decision: 'approve' })).status).toBe(409)
  })

  it('hides a declined request from another Viewer, and from a User, and shows it to its requester and the Owner', async () => {
    const id = await raise()
    await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'decline', reason: 'Not now' })
    expect((await listed('viewer2')).requests).toEqual([])
    expect((await listed('member')).requests).toEqual([])
    expect((await listed('viewer')).requests.map((r) => r.id)).toEqual([id])
    expect((await listed('owner')).requests.map((r) => r.id)).toEqual([id])
  })

  it('answers 404 for a request that does not exist, is on another dashboard, or is a comment', async () => {
    const id = await raise()
    expect((await call('POST', `${BASE}/nope/decision`, 'owner', { decision: 'approve' })).status).toBe(404)
    expect((await call('POST', `/agents/${AGENT}/dashboards/other/requests/${id}/decision`, 'owner', { decision: 'approve' })).status).toBe(404)
    sessions.add('s')
    sessionStarters.set('s', 'member')
    activeSessionIds.push('s')
    await call('POST', BASE, 'member', { anchor: ANCHOR, sessionId: 's' })
    const comment = (await listed('owner')).requests.find((r) => r.kind === 'comment')!
    expect((await call('POST', `${BASE}/${comment.id}/decision`, 'owner', { decision: 'decline' })).status).toBe(404)
    expect((await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'maybe' })).status).toBe(400)
  })
})

describe('withdrawing', () => {
  it('lets only the requester withdraw, and only while the request waits', async () => {
    const id = await raise()
    for (const user of ['viewer2', 'member', 'owner']) {
      expect((await call('POST', `${BASE}/${id}/withdraw`, user)).status, user).toBe(409)
    }
    expect((await listed('owner')).requests[0].status).toBe('pending')
    expect((await call('POST', `${BASE}/${id}/withdraw`, 'viewer')).status).toBe(200)
    expect((await listed('viewer')).requests).toEqual([])
    expect((await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })).status).toBe(409)
    expect(started).toEqual([])
  })
})

describe('reading', () => {
  it('reads empty and pending dashboards without session state or recovery writes', async () => {
    const update = vi.spyOn(testDb, 'update')
    expect((await listed('viewer')).requests).toEqual([])
    await raise()
    expect((await listed('owner')).requests).toHaveLength(1)
    expect(readLive).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('recovers an approval that never got its session without reading the actor', async () => {
    const id = await raise()
    await approveDashboardRequest({ agentSlug: AGENT, dashboardSlug: 'revenue' }, id, 'owner', 1)
    expect((await listed('viewer')).requests[0]).toMatchObject({ id, status: 'pending' })
    expect(readLive).not.toHaveBeenCalled()
  })

  it('turns work whose session is no longer running to done, and tells the Viewer who asked', async () => {
    const id = await raise()
    await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })
    const update = vi.spyOn(testDb, 'update')
    expect((await listed('viewer')).requests[0].status).toBe('approved')
    expect(update).not.toHaveBeenCalled()
    mocks.notified.length = 0
    mocks.published.length = 0
    activeSessionIds = []
    expect((await listed('viewer2')).requests[0]).toMatchObject({ id, status: 'done' })
    // Nothing was marked, so nothing says the request is done: the turn may have ended on a question or a stop.
    expect(mocks.notified).toMatchObject([{ requestId: id, recipientUserIds: ['viewer'], sessionId: 'session-1', title: 'Revenue Analyst stopped working on your request' }])
    expect(mocks.published).toEqual([{ type: 'dashboard_requests_changed', agentSlug: AGENT, dashboardSlug: 'revenue' }])
    // Read again: nothing more to close, nobody told twice.
    await listed('viewer')
    expect(mocks.notified).toHaveLength(1)
  })

  it('says the request is finished only when the agent marked a change', async () => {
    const id = await raise()
    await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })
    await markDashboardChange({ agentSlug: AGENT, dashboardSlug: 'revenue', sessionId: 'session-1', selector: '#chart', note: 'Split by region.' })
    mocks.notified.length = 0
    activeSessionIds = []
    await listed('viewer')
    expect(mocks.notified).toMatchObject([{ requestId: id, title: 'Revenue Analyst finished your request', body: 'Open the dashboard to see what changed.' }])
  })

  it('does not say finished when the turn failed, even with a change marked', async () => {
    const id = await raise()
    await call('POST', `${BASE}/${id}/decision`, 'owner', { decision: 'approve' })
    await markDashboardChange({ agentSlug: AGENT, dashboardSlug: 'revenue', sessionId: 'session-1', selector: '#chart', note: 'Split by region.' })
    mocks.notified.length = 0
    await dashboardWorkEnded(AGENT, 'session-1', true)
    expect(mocks.notified).toMatchObject([{ requestId: id, title: 'Revenue Analyst stopped working on your request', body: 'It ran into an error before it finished.' }])
  })

  it('withdraws what a member had waiting when they are removed', async () => {
    const id = await raise()
    await memberLeftAgent(AGENT, 'viewer')
    expect((await listed('owner')).requests).toEqual([])
    expect((await testDb.select().from(schema.dashboardRequests).all())[0]).toMatchObject({ id, status: 'withdrawn' })
  })

  it('remembers per account how far a person has seen, and tells nobody', async () => {
    expect(await (await call('GET', BASE, 'viewer')).json()).toMatchObject({ seenThrough: 0 })
    const through = Date.now() - 1000
    mocks.published.length = 0
    expect((await call('POST', `${BASE}/seen`, 'viewer', { through })).status).toBe(204)
    expect(await (await call('GET', BASE, 'viewer')).json()).toMatchObject({ seenThrough: through })
    expect(await (await call('GET', BASE, 'viewer2')).json()).toMatchObject({ seenThrough: 0 })
    expect(mocks.published).toEqual([])
    expect((await call('POST', `${BASE}/seen`, 'viewer', { through: 'yesterday' })).status).toBe(400)
    expect((await call('POST', `${BASE}/seen`, 'outsider', { through })).status).toBe(403)
  })

  it('keeps a request whose notification failed, and reports the failure with the agent and dashboard and none of the request\'s words', async () => {
    mocks.failNotifying.on = true
    const res = await call('POST', BASE, 'viewer', { anchor: ANCHOR, body: SECRET_TEXT })
    expect(res.status).toBe(201)
    expect((await listed('owner')).requests).toHaveLength(1)
    expect(mocks.captured).toHaveLength(1)
    expect(mocks.captured[0].context).toEqual({ tags: { service: 'dashboard-requests', operation: 'notify' }, extra: { agentId: AGENT, dashboardSlug: 'revenue' } })
    expect(JSON.stringify(mocks.captured[0])).not.toContain('Split')
  })
})

describe('without sign-in (the desktop app)', () => {
  it('records a comment for the one local person, who also counts as the owner', async () => {
    authMode = false
    sessions.add('s')
    activeSessionIds.push('s')
    expect((await call('POST', BASE, null, { anchor: ANCHOR, sessionId: 's' })).status).toBe(201)
    const res = await call('GET', BASE, null)
    expect(await res.json()).toMatchObject({ canDecide: true, requests: [{ kind: 'comment', status: 'approved', mine: true, requester: null }] })
  })
})
