import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { mutateSettings } from '@shared/lib/config/settings'
import { backgroundSettled } from '@shared/lib/background'
import type { GlobalFeedEvent } from '@shared/lib/notifications/global-feed'

// The store and the error reporter are the real ones, except where a test
// says what the next report's write does, or reads what was signaled.
const fake = vi.hoisted(() => ({
  nextReport: null as (() => Promise<{ changed: boolean; dropped: boolean }>) | null,
  captureMessage: vi.fn(),
}))
vi.mock('@shared/lib/presence/presence-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/lib/presence/presence-store')>()
  const reportPresence: typeof actual.reportPresence = (...args) => {
    const override = fake.nextReport
    fake.nextReport = null
    return override ? override() : actual.reportPresence(...args)
  }
  return { ...actual, reportPresence }
})
vi.mock('@shared/lib/error-reporting', async (importOriginal) => ({
  ...await importOriginal<typeof import('@shared/lib/error-reporting')>(),
  captureMessage: fake.captureMessage,
}))

let directory: string
let db: typeof import('@shared/lib/db')
let authModule: typeof import('@shared/lib/auth')
let members: typeof import('@shared/lib/services/agent-members-service')
let feedRoute: typeof import('../lib/notifications-feed')
let app: Hono

const agentSlug = '0123456789'
const privateAgent = 'private-agent'
const KNOWN_SESSION = 'session-known'
const people: Record<string, { id: string; token: string }> = {}

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-presence-'))
  for (const slug of [agentSlug, privateAgent]) fs.mkdirSync(path.join(directory, 'agents', slug), { recursive: true })
  vi.stubEnv('SUPERAGENT_DATA_DIR', directory)
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('AUTH_PROVIDERS_JSON', '[]')
  vi.stubEnv('BETTER_AUTH_SECRET', 'presence-test-secret-0123456789abcdef0123456789abcdef')
  db = await import('@shared/lib/db')
  await db.openDatabase()
  await mutateSettings((s) => {
    s.auth = { signupMode: 'open', requireAdminApproval: false }
  })
  authModule = await import('@shared/lib/auth')
  members = await import('@shared/lib/services/agent-members-service')
  feedRoute = await import('../lib/notifications-feed')
  const { Authenticated, ResolveAgent } = await import('../middleware/auth')
  const { default: presence, agentPresenceBatch } = await import('./agent-presence')
  app = new Hono()
  app.use('/api/agents/*', Authenticated())
  app.route('/api/agents/presence/batch', agentPresenceBatch)
  app.use('/api/agents/:id/*', ResolveAgent())
  // The route asks the agent whether a session is its own. These agents have
  // no actor here, so the resolved reference answers for one known session.
  app.use('/api/agents/:id/*', async (c, next) => {
    const resolved = c.get('agentRecord' as never) as object
    c.set('agentRecord' as never, { ...resolved, sessions: { isKnown: async (id: string) => id === KNOWN_SESSION } } as never)
    await next()
  })
  app.route('/api/agents/:id/presence', presence)
  // The first account of a fresh install is the admin.
  for (const name of ['admin', 'owner', 'user', 'viewer', 'outsider']) {
    const result = await (await authModule.getAuth()).api.signUpEmail({ body: { name, email: `${name}@example.test`, password: 'PresenceTesting123!' } })
    people[name] = { id: result.user.id, token: result.token! }
  }
  const { agentAcl, agents } = await import('@shared/lib/db/schema')
  await db.db.insert(agents).values([agentSlug, privateAgent].map((slug) => ({ slug, name: slug, createdAt: new Date(0), runtime: 'local' }))).run()
  for (const [index, role] of ['owner', 'user', 'viewer'].entries()) {
    await db.db.insert(agentAcl).values({ id: randomUUID(), userId: people[role].id, agentSlug, role: role as 'owner' | 'user' | 'viewer', createdAt: new Date(index * 1000) }).run()
  }
  await db.db.insert(agentAcl).values({ id: randomUUID(), userId: people.outsider.id, agentSlug: privateAgent, role: 'owner', createdAt: new Date(0) }).run()
})
afterAll(async () => {
  authModule.resetAuth()
  await db.closeDatabase()
  vi.unstubAllEnvs()
  fs.rmSync(directory, { recursive: true, force: true })
})

const headers = (name: string | null) => ({ 'content-type': 'application/json', ...(name ? { authorization: `Bearer ${people[name].token}` } : {}) })
const tab = (name: string) => `tab-${name}-00000000`
function post(name: string | null, body: unknown, slug = agentSlug) {
  return app.request(`/api/agents/${slug}/presence`, { method: 'POST', headers: headers(name), body: typeof body === 'string' ? body : JSON.stringify(body) })
}
const hereIn = (name: string, place: unknown, slug = agentSlug) => post(name, { state: 'here', tabId: tab(name), place }, slug)
const leave = (name: string, slug = agentSlug) => post(name, { state: 'left', tabId: tab(name) }, slug)
async function batch(name: string | null, agentSlugs: string[]) {
  const response = await app.request('/api/agents/presence/batch', { method: 'POST', headers: headers(name), body: JSON.stringify({ agentSlugs }) })
  return { status: response.status, body: response.ok ? await response.json() as Record<string, { status: number; here?: { id: string; name: string; avatarColor: string; place: unknown }[] }> : null }
}
const sessionPlace = { kind: 'session', sessionId: KNOWN_SESSION }

/** A notifications stream for one person: every feed event it would send. */
async function openFeed(name: string) {
  const seen: GlobalFeedEvent[] = []
  const controller = new AbortController()
  await feedRoute.openNotificationsFeed({ user: { id: people[name].id }, deliver: event => seen.push(event), signal: controller.signal, onLoadError: () => { throw new Error('feed load failed') } })
  return { presenceHints: () => seen.filter(event => event.type === 'agent_presence_changed'), close: () => controller.abort() }
}

describe('POST /api/agents/:id/presence', () => {
  it.each(['owner', 'user', 'viewer', 'admin'])('shows a %s who has the session open, to anyone who can open the agent', async (name) => {
    expect((await hereIn(name, sessionPlace)).status).toBe(200)
    const { body } = await batch('viewer', [agentSlug])
    expect(body?.[agentSlug]?.here).toContainEqual({ id: people[name].id, name, email: `${name}@example.test`, image: null, avatarColor: expect.any(String), place: sessionPlace })
    expect((await leave(name)).status).toBe(200)
    expect((await batch('viewer', [agentSlug])).body?.[agentSlug]?.here?.some(person => person.id === people[name].id)).toBe(false)
  })

  it('refuses someone who cannot open the agent, signed out, and an agent that does not exist', async () => {
    expect((await hereIn('outsider', sessionPlace)).status).toBe(403)
    expect((await post(null, { state: 'here', tabId: tab('nobody'), place: sessionPlace })).status).toBe(401)
    expect((await hereIn('viewer', sessionPlace, 'does-not-exist')).status).toBe(404)
    expect((await batch('owner', [agentSlug])).body?.[agentSlug]?.here).toEqual([])
  })

  it('answers 404 for a session that is not this agent\'s, and shows nobody', async () => {
    expect((await hereIn('user', { kind: 'session', sessionId: 'someone-elses-session' })).status).toBe(404)
    expect((await batch('owner', [agentSlug])).body?.[agentSlug]?.here).toEqual([])
  })

  it.each([
    ['not JSON', '{'],
    ['no state', { tabId: tab('user'), place: sessionPlace }],
    ['an unknown state', { state: 'lurking', tabId: tab('user'), place: sessionPlace }],
    ['here without a place', { state: 'here', tabId: tab('user') }],
    ['an unknown kind of place', { state: 'here', tabId: tab('user'), place: { kind: 'settings' } }],
    // A place is a session or a dashboard; the agent's home is not one.
    ['the agent\'s home as a place', { state: 'here', tabId: tab('user'), place: { kind: 'home' } }],
    ['a session place without its id', { state: 'here', tabId: tab('user'), place: { kind: 'session' } }],
    ['no tab id', { state: 'here', place: sessionPlace }],
    ['an oversized tab id', { state: 'here', tabId: 'x'.repeat(65), place: sessionPlace }],
  ])('rejects a report with %s', async (_name, body) => {
    expect((await post('user', body)).status).toBe(400)
    expect((await batch('owner', [agentSlug])).body?.[agentSlug]?.here).toEqual([])
  })

  it('keeps one person to a few entries however many tab ids they send, so everyone else still shows', async () => {
    const { PRESENCE_ENTRIES_PER_PERSON_MAX } = await import('@shared/lib/presence/presence-schema')
    for (let i = 0; i < 40; i++) {
      expect((await post('viewer', { state: 'here', tabId: `flood-tab-${i}-0000`, place: { kind: 'dashboard', dashboardSlug: `board-${i}` } })).status).toBe(200)
    }
    expect((await hereIn('owner', sessionPlace)).status).toBe(200)
    const here = (await batch('user', [agentSlug])).body?.[agentSlug]?.here ?? []
    expect(here.filter(person => person.id === people.viewer.id)).toHaveLength(PRESENCE_ENTRIES_PER_PERSON_MAX)
    expect(here.some(person => person.id === people.owner.id)).toBe(true)
  })

  it('answers 429 once a person is past their reports for the minute, and still serves everyone else', async () => {
    const { PRESENCE_REPORTS_PER_MINUTE } = await import('./agent-presence')
    for (let i = 0; i < PRESENCE_REPORTS_PER_MINUTE; i++) expect((await hereIn('viewer', sessionPlace)).status).toBe(200)
    const refused = await hereIn('viewer', sessionPlace)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ error: 'Too many presence reports. Please slow down.' })
    expect((await hereIn('owner', sessionPlace)).status).toBe(200)
  })

  it('answers a report whose write lost every retry as not kept, not as an error, and signals it', async () => {
    const { ReduceRecordExhaustedError } = await import('@shared/lib/app-state')
    fake.captureMessage.mockClear()
    fake.nextReport = () => Promise.reject(new ReduceRecordExhaustedError('changed under 64 updates in a row'))
    const response = await hereIn('user', sessionPlace)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(fake.captureMessage.mock.calls).toEqual([['Presence report dropped: write-contended', {
      level: 'warning',
      tags: { service: 'presence', operation: 'report', reason: 'write-contended', agentSlug },
    }]])
    // Nothing that names a person, a tab or a session leaves with the signal.
    expect(JSON.stringify(fake.captureMessage.mock.calls)).not.toMatch(new RegExp(`${people.user.id}|${tab('user')}|${KNOWN_SESSION}`))
  })

  it('still fails when the store fails some other way', async () => {
    fake.nextReport = () => Promise.reject(new Error('backend down'))
    expect((await hereIn('user', sessionPlace)).status).toBe(500)
  })

  it('signals a report dropped because the record is full', async () => {
    fake.captureMessage.mockClear()
    fake.nextReport = () => Promise.resolve({ changed: false, dropped: true })
    expect((await hereIn('user', sessionPlace)).status).toBe(200)
    expect(fake.captureMessage.mock.calls).toEqual([['Presence report dropped: record-full', {
      level: 'warning',
      tags: { service: 'presence', operation: 'report', reason: 'record-full', agentSlug },
    }]])
  })

  it('accepts a dashboard as a place', async () => {
    expect((await hereIn('viewer', { kind: 'dashboard', dashboardSlug: 'revenue' })).status).toBe(200)
    const here = (await batch('owner', [agentSlug])).body?.[agentSlug]?.here
    expect(here?.map(person => [person.name, person.place])).toEqual([['viewer', { kind: 'dashboard', dashboardSlug: 'revenue' }]])
    await leave('viewer')
  })
})

describe('POST /api/agents/presence/batch', () => {
  it('answers each agent for itself: readable, forbidden, unknown', async () => {
    await hereIn('user', sessionPlace)
    const { status, body } = await batch('viewer', [agentSlug, privateAgent, 'does-not-exist'])
    expect(status).toBe(200)
    expect(body?.[agentSlug]).toMatchObject({ status: 200, here: [{ id: people.user.id }] })
    expect(body?.[privateAgent]).toEqual({ status: 403 })
    expect(body?.['does-not-exist']).toEqual({ status: 404 })
    await leave('user')
  })

  it('gives each person their stored color, so a face is drawn the same here as everywhere else', async () => {
    const { user } = await import('@shared/lib/db/schema')
    const { eq } = await import('drizzle-orm')
    // Not the column's default, so the answer can only be the stored value.
    await db.db.update(user).set({ avatarColor: 'tonal-pink' }).where(eq(user.id, people.user.id)).run()
    await hereIn('user', sessionPlace)
    const here = (await batch('viewer', [agentSlug])).body?.[agentSlug]?.here
    expect(here?.map(person => [person.id, person.avatarColor])).toEqual([[people.user.id, 'tonal-pink']])
    await leave('user')
  })

  it('refuses a signed-out caller and a malformed request', async () => {
    expect((await batch(null, [agentSlug])).status).toBe(401)
    expect((await batch('viewer', [])).status).toBe(400)
    expect((await batch('viewer', Array.from({ length: 101 }, (_, i) => `agent-${i}`))).status).toBe(400)
  })
})

describe('the presence hint on the notifications stream', () => {
  it('reaches the people who can open the agent and nobody else, once per change', async () => {
    const [viewer, outsider] = await Promise.all([openFeed('viewer'), openFeed('outsider')])
    try {
      await hereIn('user', sessionPlace)
      await backgroundSettled()
      await vi.waitFor(() => expect(viewer.presenceHints()).toEqual([{ type: 'agent_presence_changed', agentSlug }]))
      expect(outsider.presenceHints()).toEqual([])

      // A renewal changes nothing anyone can see: no second hint.
      await hereIn('user', sessionPlace)
      await backgroundSettled()
      expect(viewer.presenceHints()).toHaveLength(1)

      await leave('user')
      await backgroundSettled()
      await vi.waitFor(() => expect(viewer.presenceHints()).toHaveLength(2))
      expect(outsider.presenceHints()).toEqual([])
    } finally {
      viewer.close()
      outsider.close()
    }
  })

  it('stops reaching someone whose access was revoked, who can no longer read or report', async () => {
    // The owner's stream is the control: once the hint has reached it, it has
    // been sent, and the revoked viewer either got it too or never will.
    const [viewer, owner] = await Promise.all([openFeed('viewer'), openFeed('owner')])
    try {
      expect(await members.removeMember(agentSlug, people.viewer.id)).toBe('done')
      await members.notifyAgentMembersChanged(agentSlug, people.viewer.id)
      await backgroundSettled()
      // The stream reloads its agents on the membership hint.
      await vi.waitFor(async () => expect((await batch('viewer', [agentSlug])).body?.[agentSlug]).toEqual({ status: 403 }))

      await hereIn('user', sessionPlace)
      await backgroundSettled()
      await vi.waitFor(() => expect(owner.presenceHints()).toEqual([{ type: 'agent_presence_changed', agentSlug }]))
      expect(viewer.presenceHints()).toEqual([])
      expect((await hereIn('viewer', sessionPlace)).status).toBe(403)
      await leave('user')
    } finally {
      viewer.close()
      owner.close()
    }
  })
})
