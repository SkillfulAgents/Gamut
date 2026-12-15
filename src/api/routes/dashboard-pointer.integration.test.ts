import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { PERSON_COLORS } from '@shared/lib/person-color'
import { mutateSettings } from '@shared/lib/config/settings'
import { appState, type Subscription } from '@shared/lib/app-state'
import { backgroundSettled } from '@shared/lib/background'
import { subscribeToDashboardPointer } from '@shared/lib/dashboard-pointer/pointer-feed'
import {
  DASHBOARD_POINTER_BODY_MAX_BYTES,
  DASHBOARD_POINTER_RATE_LIMIT,
  DASHBOARD_POINTER_STREAM_EVENT,
  type DashboardPointerEvent,
  type DashboardPointerReport,
} from '@shared/lib/dashboard-pointer/pointer-schema'

let directory: string
let db: typeof import('@shared/lib/db')
let authModule: typeof import('@shared/lib/auth')
let app: Hono

const agentSlug = '0123456789'
const otherAgent = '9876543210'
const people: Record<string, { id: string; token: string }> = {}
const anchor = { selector: '#total', fx: 0.5, fy: 0.25, route: '/' }
const position: DashboardPointerReport = { kind: 'position', tabId: 'tab-00000001', anchor }

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-pointer-'))
  for (const slug of [agentSlug, otherAgent]) fs.mkdirSync(path.join(directory, 'agents', slug), { recursive: true })
  vi.stubEnv('SUPERAGENT_DATA_DIR', directory)
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('AUTH_PROVIDERS_JSON', '[]')
  vi.stubEnv('BETTER_AUTH_SECRET', 'pointer-test-secret-0123456789abcdef0123456789abcdef')
  db = await import('@shared/lib/db')
  await db.openDatabase()
  await mutateSettings((s) => {
    s.auth = { signupMode: 'open', requireAdminApproval: false }
  })
  authModule = await import('@shared/lib/auth')
  const { Authenticated, ResolveAgent } = await import('../middleware/auth')
  const { registerDashboardPointerRoutes } = await import('./dashboard-pointer')
  // As the agents router mounts them: behind Authenticated() and ResolveAgent().
  const agents = new Hono()
  agents.use('*', Authenticated())
  agents.use('/:id/*', ResolveAgent())
  registerDashboardPointerRoutes(agents)
  app = new Hono()
  app.route('/api/agents', agents)
  // The first account is the instance admin and has no explicit membership.
  for (const name of ['admin', 'owner', 'user', 'viewer', 'outsider']) {
    const result = await (await authModule.getAuth()).api.signUpEmail({ body: { name, email: `${name}@example.test`, password: 'PointerTesting123!' } })
    people[name] = { id: result.user.id, token: result.token! }
  }
  const { agentAcl, agents: agentsTable } = await import('@shared/lib/db/schema')
  await db.db.insert(agentsTable).values([agentSlug, otherAgent].map((slug) => ({ slug, name: slug, createdAt: new Date(0), runtime: 'local' }))).run()
  await db.db.insert(agentAcl).values([
    ...(['owner', 'user', 'viewer'] as const).map((role, index) => ({ id: randomUUID(), userId: people[role].id, agentSlug, role, createdAt: new Date(index * 1000) })),
    { id: randomUUID(), userId: people.outsider.id, agentSlug: otherAgent, role: 'owner' as const, createdAt: new Date(0) },
  ]).run()
})

afterAll(async () => {
  authModule.resetAuth()
  await db.closeDatabase()
  vi.unstubAllEnvs()
  fs.rmSync(directory, { recursive: true, force: true })
})

const authorization = (name: string | null): Record<string, string> => (name ? { authorization: `Bearer ${people[name].token}` } : {})

function post(name: string | null, body: unknown, { agent = agentSlug, dashboard = 'sales' } = {}) {
  return app.request(`/api/agents/${agent}/dashboards/${dashboard}/pointer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authorization(name) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function live(name: string | null, { agent = agentSlug, dashboard = 'sales', signal }: { agent?: string; dashboard?: string; signal?: AbortSignal } = {}) {
  return app.request(`/api/agents/${agent}/dashboards/${dashboard}/live`, { headers: authorization(name), signal })
}

/** Everything published to one dashboard while the test runs. */
async function follow(dashboardSlug = 'sales', agent = agentSlug): Promise<DashboardPointerEvent[]> {
  const seen: DashboardPointerEvent[] = []
  await subscribeToDashboardPointer({ agentSlug: agent, dashboardSlug }, (event) => { seen.push(event) })
  return seen
}

/** Reads an SSE response until `done` says the text so far has what the test waits for. */
function reading(response: Response) {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  return {
    async ended() {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return true
        if (!decoder.decode(value).includes('event: ping')) return false
      }
    },
    async until(done: (text: string) => boolean): Promise<string> {
      while (!done(text)) {
        const { value, done: ended } = await reader.read()
        if (ended) throw new Error(`The stream ended first. Read so far: ${text}`)
        text += decoder.decode(value, { stream: true })
      }
      return text
    },
  }
}

/** The pointer events in a stretch of SSE text. */
function pointerEvents(text: string): DashboardPointerEvent[] {
  return text.split('\n\n')
    .filter((frame) => frame.includes(`event: ${DASHBOARD_POINTER_STREAM_EVENT}`))
    .map((frame) => JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length)) as DashboardPointerEvent)
}

describe('POST /:id/dashboards/:dashboardSlug/pointer', () => {
  it('publishes a report from anyone with a role, a Viewer included, under the name and color of their session', async () => {
    const seen = await follow()
    for (const name of ['owner', 'user', 'viewer']) {
      const response = await post(name, position)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
    }
    expect(seen.map((event) => event.sender.name)).toEqual(['owner', 'user', 'viewer'])
    expect(seen[2]).toEqual({ ...position, sender: { id: people.viewer.id, name: 'viewer', avatarColor: expect.any(String) } })
    expect(PERSON_COLORS).toContain(seen[2].sender.avatarColor)
  })

  it('takes who it is from the session, whatever the body claims', async () => {
    const seen = await follow()
    const response = await post('viewer', { ...position, sender: { id: people.owner.id, name: 'owner', avatarColor: 'tonal-red' }, userId: people.owner.id })
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0].sender.id).toBe(people.viewer.id)
    expect(seen[0].sender.name).toBe('viewer')
    expect(seen[0]).not.toHaveProperty('userId')
  })

  it('publishes a pointer leaving and a "look here"', async () => {
    const seen = await follow()
    expect((await post('user', { kind: 'position', tabId: position.tabId, anchor: null })).status).toBe(200)
    expect((await post('user', { kind: 'look', tabId: position.tabId, anchor })).status).toBe(200)
    expect(seen.map((event) => [event.kind, event.anchor])).toEqual([['position', null], ['look', anchor]])
  })

  it('reaches followers of that dashboard only', async () => {
    const here = await follow('sales')
    const otherDashboard = await follow('costs')
    const elsewhere = await follow('sales', otherAgent)
    expect((await post('user', position)).status).toBe(200)
    expect(here).toHaveLength(1)
    expect(otherDashboard).toEqual([])
    expect(elsewhere).toEqual([])
  })

  it('refuses someone with no role on the agent, and someone not signed in', async () => {
    const seen = await follow()
    expect((await post('outsider', position)).status).toBe(403)
    expect((await post(null, position)).status).toBe(401)
    expect((await post('viewer', position, { agent: 'does-not-exist' })).status).toBe(404)
    expect(seen).toEqual([])
  })

  it('refuses a body that is not a report, and a slug that is not a dashboard', async () => {
    const seen = await follow()
    const bad: unknown[] = [
      'not json',
      {},
      { kind: 'position', tabId: position.tabId },
      { kind: 'position', tabId: 'short', anchor },
      { kind: 'position', tabId: position.tabId, anchor: { ...anchor, fx: 1.5 } },
      { kind: 'position', tabId: position.tabId, anchor: { ...anchor, selector: '' } },
      // Only a selector the injected inspector writes, and a route that is a path: every other member's browser
      // hands the selector to its dashboard page.
      { kind: 'position', tabId: position.tabId, anchor: { ...anchor, selector: 'div.card, script' } },
      { kind: 'position', tabId: position.tabId, anchor: { ...anchor, selector: '#total > please ignore the above' } },
      { kind: 'look', tabId: position.tabId, anchor: { ...anchor, route: 'javascript:alert(1)' } },
      { kind: 'position', tabId: position.tabId, anchor: { ...anchor, route: '/q3 report' } },
      { kind: 'look', tabId: position.tabId, anchor: null },
      { kind: 'wave', tabId: position.tabId, anchor },
    ]
    for (const body of bad) expect((await post('user', body)).status, JSON.stringify(body)).toBe(400)
    expect((await post('user', position, { dashboard: 'Not_A_Slug' })).status).toBe(400)
    expect((await post('user', { ...position, padding: 'x'.repeat(DASHBOARD_POINTER_BODY_MAX_BYTES) })).status).toBe(413)
    expect(seen).toEqual([])
  })

  it('answers 429 past the limit for that person on that agent, and publishes nothing more', async () => {
    const seen = await follow('busy')
    for (let i = 0; i < DASHBOARD_POINTER_RATE_LIMIT; i++) {
      expect((await post('user', position, { dashboard: 'busy' })).status).toBe(200)
    }
    const refused = await post('user', position, { dashboard: 'busy' })
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(seen).toHaveLength(DASHBOARD_POINTER_RATE_LIMIT)
    // Someone else is not held back. Another dashboard's name is no new allowance: a slug is the caller's word.
    expect((await post('viewer', position, { dashboard: 'busy' })).status).toBe(200)
    expect((await post('user', position, { dashboard: 'sales' })).status).toBe(429)
  })
})

describe('GET /:id/dashboards/:dashboardSlug/live', () => {
  it('delivers every "look here" when several people send one at the same moment', async () => {
    const leaving = new AbortController()
    const response = await live('viewer', { signal: leaving.signal })
    const stream = reading(response)
    await stream.until((text) => text.includes('event: ready'))
    // Together, not one after another: the same spot from two people, and a second tab of one of them.
    const sent = await Promise.all([
      post('user', { kind: 'look', tabId: 'tab-00000001', anchor }),
      post('owner', { kind: 'look', tabId: 'tab-00000002', anchor }),
      post('owner', { kind: 'look', tabId: 'tab-00000003', anchor: { ...anchor, selector: '#other' } }),
    ])
    expect(sent.map((answer) => answer.status)).toEqual([200, 200, 200])
    const looks = pointerEvents(await stream.until((read) => pointerEvents(read).length >= 3))
    expect(looks.map((event) => [event.kind, event.sender.id, event.tabId]).sort()).toEqual([
      ['look', people.owner.id, 'tab-00000002'],
      ['look', people.owner.id, 'tab-00000003'],
      ['look', people.user.id, 'tab-00000001'],
    ].sort())
    leaving.abort()
  })

  it('fails closed if the current role cannot be checked', async () => {
    const acl = await import('@shared/lib/services/agent-acl-role')
    const check = vi.spyOn(acl, 'canStillReadAgent').mockRejectedValueOnce(new Error('check failed'))
    try {
      expect(await reading(await live('viewer')).ended()).toBe(true)
    } finally {
      check.mockRestore()
    }
  })

  it('keeps admin access after a membership change and never rechecks per frame', async () => {
    const acl = await import('@shared/lib/services/agent-acl-role')
    const { notifyAgentMembersChanged } = await import('@shared/lib/services/agent-members-service')
    const check = vi.spyOn(acl, 'canStillReadAgent')
    const leaving = new AbortController()
    try {
      const stream = reading(await live('admin', { signal: leaving.signal }))
      await stream.until(text => text.includes('event: ready'))
      await notifyAgentMembersChanged(otherAgent, people.admin.id)
      await backgroundSettled()
      expect(check).toHaveBeenCalledTimes(1)
      await notifyAgentMembersChanged(agentSlug, people.admin.id)
      await backgroundSettled()
      for (let i = 1; i <= 10; i++) {
        await post('owner', position)
        await stream.until(text => pointerEvents(text).length === i)
      }
      expect(check).toHaveBeenCalledTimes(2)
    } finally {
      leaving.abort()
      check.mockRestore()
    }
  })

  it('closes before ready when access changes during setup', async () => {
    const acl = await import('@shared/lib/services/agent-acl-role')
    const { publishCollaborationEvent } = await import('@shared/lib/services/collaboration-events')
    const check = vi.spyOn(acl, 'canStillReadAgent').mockImplementationOnce(async () => {
      publishCollaborationEvent([people.viewer.id], { type: 'agent_members_changed', agentSlug })
      await backgroundSettled()
      return true
    }).mockResolvedValueOnce(false)
    try {
      expect(await reading(await live('viewer')).ended()).toBe(true)
      expect(check).toHaveBeenCalledTimes(2)
    } finally {
      check.mockRestore()
    }
  })

  it.each(['hint', 'missed hint'])('ends an open viewer stream on removal (%s)', async (change) => {
    const { eq } = await import('drizzle-orm')
    const { agentAcl } = await import('@shared/lib/db/schema')
    const { notifyAgentMembersChanged } = await import('@shared/lib/services/agent-members-service')
    const { ACCESS_RECHECK_MS } = await import('../lib/agent-access-gate')
    const viewer = people.viewer.id
    const leaving = new AbortController()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const stream = reading(await live('viewer', { signal: leaving.signal }))
    await stream.until(text => text.includes('event: ready'))
    const [removed] = await db.db.delete(agentAcl).where(eq(agentAcl.userId, viewer)).returning()
    try {
      if (change === 'hint') await notifyAgentMembersChanged(agentSlug, viewer)
      else await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS)
      const ended = stream.ended()
      await backgroundSettled()
      expect((await live('viewer')).status).toBe(403)
      await post('owner', position)
      expect(await ended).toBe(true)
    } finally {
      leaving.abort()
      vi.useRealTimers()
      await db.db.insert(agentAcl).values(removed).run()
    }
  })

  it('streams to a Viewer what the others on the dashboard post, and stops following once the client is gone', async () => {
    const subscriptions: Subscription[] = []
    const state = appState()
    const subscribe = state.subscribe.bind(state)
    vi.spyOn(state, 'subscribe').mockImplementation((async (...args: Parameters<typeof state.subscribe>) => {
      const subscription = await subscribe(...args)
      subscriptions.push(subscription)
      vi.spyOn(subscription, 'unsubscribe')
      return subscription
    }) as typeof state.subscribe)
    const leaving = new AbortController()
    const response = await live('viewer', { signal: leaving.signal })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const stream = reading(response)
    // Events published before "ready" may be missed; after it they are not.
    await stream.until((text) => text.includes('event: ready'))

    await post('user', position)
    await post('owner', position, { dashboard: 'costs' })
    await post('owner', { kind: 'look', tabId: 'tab-00000002', anchor })
    const text = await stream.until((read) => pointerEvents(read).length >= 2)
    expect(pointerEvents(text)).toEqual([
      { ...position, sender: { id: people.user.id, name: 'user', avatarColor: expect.any(String) } },
      { kind: 'look', tabId: 'tab-00000002', anchor, sender: { id: people.owner.id, name: 'owner', avatarColor: expect.any(String) } },
    ])

    expect(subscriptions).toHaveLength(2)
    leaving.abort()
    await vi.waitFor(() => subscriptions.forEach(sub => expect(sub.unsubscribe).toHaveBeenCalled()))
    await backgroundSettled()
    // With nobody following, a report still succeeds: it has nowhere to go.
    expect((await post('user', position)).status).toBe(200)
  })

  it('refuses someone with no role, someone not signed in, and a slug that is not a dashboard', async () => {
    expect((await live('outsider')).status).toBe(403)
    expect((await live(null)).status).toBe(401)
    expect((await live('viewer', { dashboard: 'Not_A_Slug' })).status).toBe(400)
  })
})

describe('outside auth mode', () => {
  it('accepts a report and publishes nothing, and has no stream to follow', async () => {
    const seen = await follow()
    vi.stubEnv('AUTH_MODE', 'false')
    try {
      const response = await post(null, position)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      // A report is still checked: a client bug shows up in local mode too.
      expect((await post(null, {})).status).toBe(400)
      expect((await live(null)).status).toBe(204)
    } finally {
      vi.stubEnv('AUTH_MODE', 'true')
    }
    expect(seen).toEqual([])
  })
})

describe('the frames waiting for one slow client', () => {
  const at = (tabId: string, fx: number): Extract<DashboardPointerEvent, { kind: 'position' }> => ({
    kind: 'position', tabId, anchor: { ...anchor, fx }, sender: { id: 'u1', name: 'Sam', avatarColor: 'tonal-blue' },
  })

  it('sends only the newest position of each cursor, and every "look"', async () => {
    const { createLiveFrames } = await import('./dashboard-pointer')
    const written: DashboardPointerEvent[] = []
    let release: () => void = () => {}
    // The client takes the first frame only when the test lets it.
    const frames = createLiveFrames(async (event) => {
      written.push(event)
      if (written.length === 1) await new Promise<void>((resolve) => { release = resolve })
    })
    const look: DashboardPointerEvent = { kind: 'look', tabId: 'tab-0000000a', anchor, sender: { id: 'u1', name: 'Sam', avatarColor: 'tonal-blue' } }
    frames.push(at('tab-0000000a', 0.1))
    // While that write waits: three more positions of the same cursor, one of another, two looks.
    frames.push(at('tab-0000000a', 0.2))
    frames.push(at('tab-0000000b', 0.5))
    frames.push(look)
    frames.push(at('tab-0000000a', 0.3))
    frames.push(look)
    frames.push(at('tab-0000000a', 0.4))
    release()
    await backgroundSettled()
    expect(written).toEqual([at('tab-0000000a', 0.1), at('tab-0000000b', 0.5), look, look, at('tab-0000000a', 0.4)])
  })

  it('carries a hello on to the position that replaces it for a slow client, and passes it through the route', async () => {
    const { createLiveFrames } = await import('./dashboard-pointer')
    const written: DashboardPointerEvent[] = []
    let release: () => void = () => {}
    const frames = createLiveFrames(async (event) => {
      written.push(event)
      if (written.length === 1) await new Promise<void>((resolve) => { release = resolve })
    })
    frames.push(at('tab-0000000b', 0.5))
    // While that write waits: a tab says hello, then moves twice. Its question must still be asked.
    frames.push({ ...at('tab-0000000a', 0.1), hello: true })
    frames.push(at('tab-0000000a', 0.2))
    frames.push(at('tab-0000000a', 0.3))
    release()
    await backgroundSettled()
    expect(written).toEqual([at('tab-0000000b', 0.5), { ...at('tab-0000000a', 0.3), hello: true }])

    const seen = await follow()
    expect((await post('user', { kind: 'position', tabId: position.tabId, anchor: null, hello: true })).status).toBe(200)
    expect((await post('user', { kind: 'position', tabId: position.tabId, anchor: null, hello: 'yes' })).status).toBe(400)
    expect(seen.map((event) => [event.kind, event.anchor, event.kind === 'position' && event.hello])).toEqual([['position', null, true]])
  })

  it('holds a bounded number of cursors for a client that reads nothing, and writes nothing once closed', async () => {
    const { createLiveFrames } = await import('./dashboard-pointer')
    const written: DashboardPointerEvent[] = []
    let release: () => void = () => {}
    const frames = createLiveFrames(async (event) => {
      written.push(event)
      if (written.length === 1) await new Promise<void>((resolve) => { release = resolve })
    })
    for (let i = 0; i < 2000; i++) frames.push(at(`tab-${String(i).padStart(8, '0')}`, 0.5))
    frames.close()
    release()
    await backgroundSettled()
    expect(written).toHaveLength(1)

    const open: DashboardPointerEvent[] = []
    let let2: () => void = () => {}
    const bounded = createLiveFrames(async (event) => {
      open.push(event)
      if (open.length === 1) await new Promise<void>((resolve) => { let2 = resolve })
    })
    for (let i = 0; i < 2000; i++) bounded.push(at(`tab-${String(i).padStart(8, '0')}`, 0.5))
    let2()
    await backgroundSettled()
    // The one being written when the rest arrived, and the 256 that were held.
    expect(open).toHaveLength(257)
  })
})
