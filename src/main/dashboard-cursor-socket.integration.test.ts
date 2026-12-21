// @libsql-must-pass
import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'
import { afterEach, afterAll, beforeAll, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { mutateSettings } from '@shared/lib/config/settings'
import { backgroundSettled } from '@shared/lib/background'
import { subscribeToDashboardPointer } from '@shared/lib/dashboard-pointer/pointer-feed'
import {
  DASHBOARD_POINTER_BODY_MAX_BYTES,
  DASHBOARD_POINTER_RATE_LIMIT,
  pointerServerMessage,
  type PointerServerMessage,
  type DashboardPointerEvent,
  type DashboardPointerReport,
} from '@shared/lib/dashboard-pointer/pointer-schema'

let directory: string
let db: typeof import('@shared/lib/db')
let authModule: typeof import('@shared/lib/auth')

const agentSlug = '0123456789'
const otherAgent = '9876543210'
const people: Record<string, { id: string; token: string }> = {}
const anchor = { selector: '#total', fx: 0.5, fy: 0.25, route: '/' }
const position: DashboardPointerReport = { kind: 'position', anchor }
const left: DashboardPointerReport = { kind: 'position', anchor: null }
const at = (fx: number): DashboardPointerReport => ({ kind: 'position', anchor: { ...anchor, fx } })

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
  for (const name of ['admin', 'owner', 'user', 'viewer', 'outsider']) {
    const result = await (
      await authModule.getAuth()
    ).api.signUpEmail({ body: { name, email: `${name}@example.test`, password: 'PointerTesting123!' } })
    people[name] = { id: result.user.id, token: result.token! }
  }
  const { agentAcl, agents: agentsTable } = await import('@shared/lib/db/schema')
  await db.db
    .insert(agentsTable)
    .values([agentSlug, otherAgent].map((slug) => ({ slug, name: slug, createdAt: new Date(0), runtime: 'local' })))
    .run()
  await db.db
    .insert(agentAcl)
    .values([
      ...(['owner', 'user', 'viewer'] as const).map((role, index) => ({
        id: randomUUID(),
        userId: people[role].id,
        agentSlug,
        role,
        createdAt: new Date(index * 1000),
      })),
      { id: randomUUID(), userId: people.outsider.id, agentSlug: otherAgent, role: 'owner' as const, createdAt: new Date(0) },
    ])
    .run()
})

afterAll(async () => {
  authModule.resetAuth()
  await db.closeDatabase()
  vi.unstubAllEnvs()
  fs.rmSync(directory, { recursive: true, force: true })
})

const route = '/api/agents/0123456789/dashboards/sales/cursors'
const sales = { agentSlug, dashboardSlug: 'sales' }
const useFakeClock = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })

async function admit(name: string | null, origin?: string, url = route) {
  const { admitCursors } = await import('./dashboard-cursor-socket')
  const headers = new Headers()
  if (name) headers.set('authorization', 'Bearer ' + people[name].token)
  if (origin) headers.set('origin', origin)
  return admitCursors(url, headers, 'app.test')
}

class Socket extends EventEmitter {
  sent: PointerServerMessage[] = []
  closed = 0
  readyState = 1
  send(text: string) {
    this.sent.push(pointerServerMessage.parse(JSON.parse(text)))
  }
  close(code = 1000) {
    this.closed = code
    this.readyState = 3
    this.emit('close')
  }
  report(data: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(data)), false)
  }
  /** Every event this browser was sent, in order. */
  get events(): DashboardPointerEvent[] {
    return this.sent.flatMap((frame) => (frame.kind === 'batch' ? frame.events : []))
  }
}

async function open(name: string, over: { stillAdmitted?: () => Promise<boolean> } = {}) {
  const { serveCursors } = await import('./dashboard-cursor-socket')
  const admission = await admit(name)
  if ('status' in admission) throw new Error('refused')
  const ws = new Socket()
  await serveCursors(ws as unknown as WebSocket, { ...admission, ...over })
  return ws
}

/** Everything published on the dashboard, whoever it is for. */
async function published() {
  const events: DashboardPointerEvent[] = []
  const subscription = await subscribeToDashboardPointer(sales, (event) => {
    events.push(event)
  })
  return { events, positions: () => events.filter((event) => event.anchor), stop: () => subscription.unsubscribe() }
}

/** Lets `ticks` of the connection's 15 s pass, with the browser answering each ping. */
async function pass(ws: Socket, ticks: number) {
  for (let i = 0; i < ticks; i++) {
    await vi.advanceTimersByTimeAsync(15_000)
    ws.emit('message', Buffer.from('pong'), false)
    await backgroundSettled()
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('accepts Viewers and admins, rejects untrusted origins, missing roles and malformed dashboard slugs', async () => {
  expect(await admit('viewer', 'https://app.test')).toHaveProperty('sender.id', people.viewer.id)
  expect(await admit('admin')).toHaveProperty('sender.id', people.admin.id)
  expect(await admit('owner', 'https://other.test')).toEqual({ status: 403 })
  expect(await admit('outsider')).toEqual({ status: 403 })
  expect(await admit(null, 'https://app.test')).toEqual({ status: 401 })
  expect(await admit('viewer', undefined, route.replace('sales', 'bad!'))).toEqual({ status: 400 })
})

it('rejects an originless cookie, even with a bearer, and disables the upgrade in single-user mode', async () => {
  const { admitCursors } = await import('./dashboard-cursor-socket')
  const headers = new Headers({ cookie: 'example=test', authorization: 'Bearer ' + people.viewer.token })
  expect(await admitCursors(route, headers, 'app.test')).toEqual({ status: 403 })
  vi.stubEnv('AUTH_MODE', 'false')
  try {
    expect(await admit('viewer')).toEqual({ status: 404 })
  } finally {
    vi.stubEnv('AUTH_MODE', 'true')
  }
})

it('derives identity on the server, answers nothing, sends the others the latest position and clears on close', async () => {
  const a = await open('viewer')
  const b = await open('owner')
  const other: DashboardPointerEvent[] = []
  const sub = await subscribeToDashboardPointer({ agentSlug, dashboardSlug: 'other' }, (e) => {
    other.push(e)
  })
  try {
    a.report({ ...position, tabId: 'spoofed-tab', sender: { id: 'other' } })
    await vi.waitFor(() => expect(b.events).toMatchObject([{ sender: { id: people.viewer.id }, anchor }]))
    // Moves that arrive inside one interval reach the browser as the last of them.
    for (const fx of [0.2, 0.4, 0.8]) a.report(at(fx))
    await vi.waitFor(() => expect(b.events.at(-1)).toMatchObject({ anchor: { fx: 0.8 } }))
    expect(b.events).toHaveLength(2)
    a.close()
    await vi.waitFor(() => expect(b.events.at(-1)).toMatchObject({ sender: { id: people.viewer.id }, anchor: null }))
    // Nothing comes back to the one who reports, and nothing reaches another dashboard.
    expect(a.sent).toEqual([{ kind: 'ready' }])
    expect(other).toEqual([])
  } finally {
    a.close()
    b.close()
    await sub.unsubscribe()
  }
})

it('publishes one connection\'s reports in the order they came, a "left" straight after a position included', async () => {
  const all = await published()
  const ws = await open('viewer')
  try {
    for (const report of [at(0.1), left, at(0.2), { kind: 'look', anchor }, left]) ws.report(report)
    await backgroundSettled()
    expect(all.events.filter((event) => !('hello' in event)).map((event) => (event.kind === 'look' ? 'look' : event.anchor?.fx ?? null))).toEqual([0.1, null, 0.2, 'look', null])
  } finally {
    ws.close()
    await all.stop()
  }
})

it('shows one arrow per person, at the tab that spoke last, and never a person their own', async () => {
  const all = await published()
  const first = await open('owner')
  const second = await open('owner')
  const teammate = await open('viewer')
  try {
    first.report(at(0.1))
    await vi.waitFor(() => expect(teammate.events.at(-1)).toMatchObject({ anchor: { fx: 0.1 } }))
    second.report(at(0.9))
    await vi.waitFor(() => expect(teammate.events.at(-1)).toMatchObject({ anchor: { fx: 0.9 } }))
    // The first tab no longer has the arrow: its "left" and its close say nothing, and the arrow stays where the second put it.
    const before = all.events.length
    first.report(left)
    first.close()
    await backgroundSettled()
    expect(all.events).toHaveLength(before)
    second.report(left)
    await vi.waitFor(() => expect(teammate.events.at(-1)).toMatchObject({ sender: { id: people.owner.id }, anchor: null }))
    expect(teammate.events).toHaveLength(3)
    expect([...first.events, ...second.events]).toEqual([])
  } finally {
    for (const ws of [first, second, teammate]) ws.close()
    await all.stop()
  }
})

it('says a resting position again to each newcomer, and on each tick', async () => {
  useFakeClock()
  const all = await published()
  const resting = await open('viewer')
  resting.report(position)
  await backgroundSettled()
  const said = () => all.positions().filter((event) => event.sender.id === people.viewer.id).length
  expect(said()).toBe(1)
  const newcomers: Socket[] = []
  try {
    // Three people open the dashboard in the same moment: each one is told, the last as well as the first.
    for (const name of ['owner', 'user', 'admin']) newcomers.push(await open(name))
    await backgroundSettled()
    expect(said()).toBe(4)
    await vi.advanceTimersByTimeAsync(1_000)
    for (const newcomer of newcomers) expect(newcomer.events.at(-1)).toMatchObject({ sender: { id: people.viewer.id }, anchor })
    // Nobody moves: the position is said again so it does not run out on the others.
    await pass(resting, 1)
    expect(said()).toBe(5)
    // A pointer that left has nothing to say again.
    resting.report(left)
    await pass(resting, 1)
    expect(said()).toBe(5)
  } finally {
    for (const ws of [resting, ...newcomers]) ws.close()
    await all.stop()
  }
})

it('drops reports past one connection\'s limit without closing it, and still takes "left"', async () => {
  const all = await published()
  const ws = await open('user')
  try {
    for (let i = 0; i < DASHBOARD_POINTER_RATE_LIMIT + 25; i++) ws.report(at(i / 1000))
    await backgroundSettled()
    expect(all.positions()).toHaveLength(DASHBOARD_POINTER_RATE_LIMIT)
    expect(ws.closed).toBe(0)
    ws.report(left)
    await backgroundSettled()
    expect(all.events.at(-1)).toMatchObject({ anchor: null })
    // The limit is the connection's: another tab of the same person has its own.
    const second = await open('user')
    second.report(position)
    await backgroundSettled()
    expect(all.positions()).toHaveLength(DASHBOARD_POINTER_RATE_LIMIT + 1)
    second.close()
  } finally {
    ws.close()
    await all.stop()
  }
})

it('does not admit an invalid anchor or oversized frame', async () => {
  for (const data of [
    { ...position, anchor: { ...anchor, fx: 2 } },
    { ...position, padding: 'x'.repeat(DASHBOARD_POINTER_BODY_MAX_BYTES) },
  ]) {
    const ws = await open('viewer')
    ws.report(data)
    expect(ws.closed).toBe(4400)
  }
})

it('closes without a report when `ws` refuses what the peer sent, and reports a failure of its own', async () => {
  const reporting = await import('@shared/lib/error-reporting')
  const captured = vi.spyOn(reporting, 'captureException').mockImplementation(() => {})
  // On Node a frame over the limit never reaches the handler: `ws` refuses it and says so with an error.
  const theirs = await open('viewer')
  theirs.emit('error', Object.assign(new RangeError('Max payload size exceeded'), { code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' }))
  expect(theirs.closed).toBe(4400)
  expect(captured).not.toHaveBeenCalled()

  const ours = await open('viewer')
  ours.emit('error', new Error('write EPIPE'))
  expect(ours.closed).toBe(1011)
  expect(captured).toHaveBeenCalledOnce()
})

it.each(['revoked', 'missed', 'logout', 'demoted'])('ends both directions after access loss (%s)', async (reason) => {
  const { eq } = await import('drizzle-orm')
  const { agentAcl, authSession, user } = await import('@shared/lib/db/schema')
  const { notifyAgentMembersChanged } = await import('@shared/lib/services/agent-members-service')
  useFakeClock()
  // An admin with no role on the agent is let in for being an admin, and out when no longer one.
  const name = reason === 'demoted' ? 'admin' : 'viewer'
  const ws = await open(name)
  const peer = await open('owner')
  const id = people[name].id
  const roles = reason === 'revoked' || reason === 'missed' ? await db.db.delete(agentAcl).where(eq(agentAcl.userId, id)).returning() : []
  const sessions = reason === 'logout' ? await db.db.delete(authSession).where(eq(authSession.userId, id)).returning() : []
  if (reason === 'demoted') await db.db.update(user).set({ role: 'user' }).where(eq(user.id, id)).run()
  try {
    // A notice ends it at once. One that never arrives is caught by the next check, within a minute.
    if (reason === 'revoked') await notifyAgentMembersChanged(agentSlug, id)
    else {
      await pass(ws, 3)
      expect(ws.closed).toBe(0)
      await pass(ws, 1)
    }
    await backgroundSettled()
    expect(ws.closed).toBe(4403)
    ws.report(position)
    peer.report(position)
    await backgroundSettled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws.sent.some((frame) => frame.kind === 'batch')).toBe(false)
    expect(peer.events).toEqual([])
  } finally {
    ws.close()
    peer.close()
    if (roles.length) await db.db.insert(agentAcl).values(roles).run()
    if (sessions.length) await db.db.insert(authSession).values(sessions).run()
    if (reason === 'demoted') await db.db.update(user).set({ role: 'admin' }).where(eq(user.id, id)).run()
  }
})

it('keeps a connection through the periodic check while its account still has access', async () => {
  useFakeClock()
  // The real check, run again with the headers of the upgrade: it must come to the same answer a minute later.
  const ws = await open('viewer')
  try {
    await pass(ws, 9)
    expect(ws.closed).toBe(0)
  } finally {
    ws.close()
  }
})

it('checks access once a minute however much the pointer moves, and closes a browser that stopped answering pings', async () => {
  useFakeClock()
  const stillAdmitted = vi.fn(async () => true)
  const a = await open('owner', { stillAdmitted })
  const b = await open('viewer')
  try {
    for (let i = 0; i < 50; i++) a.report(at(i / 50))
    await backgroundSettled()
    expect(stillAdmitted).not.toHaveBeenCalled()
    await pass(a, 4)
    expect(stillAdmitted).toHaveBeenCalledOnce()
    await pass(a, 4)
    expect(stillAdmitted).toHaveBeenCalledTimes(2)
    expect(a.closed).toBe(0)
    // `b` never answered a ping. Its batches were never held back for it either.
    expect(b.closed).toBe(4408)
  } finally {
    a.close()
    b.close()
  }
})

it('closes the connection when the access check itself fails', async () => {
  useFakeClock()
  const ws = await open('owner', { stillAdmitted: () => Promise.reject(new Error('database is away')) })
  try {
    await pass(ws, 4)
    expect(ws.closed).toBe(1011)
  } finally {
    ws.close()
  }
})

it('starts nothing for a browser that leaves while the connection is being set up', async () => {
  const { serveCursors } = await import('./dashboard-cursor-socket')
  const admission = await admit('owner')
  if ('status' in admission) throw new Error('refused')
  const all = await published()
  const ws = new Socket()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const serving = serveCursors(ws as unknown as WebSocket, admission)
  ws.close()
  await serving
  await vi.advanceTimersByTimeAsync(31_000)
  await backgroundSettled()
  expect(ws.sent).toEqual([])
  expect(all.events).toEqual([])
  await all.stop()
})

it('uses the Workers socket adapter with the same permissions, frames and cleanup', async () => {
  const { upgradeCursors } = await import('../cf/lib/dashboard-cursors')
  const upgrade = (name: string) =>
    new Request('https://app.test' + route, {
      headers: { Upgrade: 'websocket', Origin: 'https://app.test', Authorization: 'Bearer ' + people[name].token },
    })
  expect((await upgradeCursors(upgrade('outsider'))).status).toBe(403)
  const peer = await open('owner')
  const events = new EventEmitter()
  const frames: PointerServerMessage[] = []
  const server = {
    accept: vi.fn(),
    addEventListener: events.on.bind(events),
    send: (data: string) => frames.push(pointerServerMessage.parse(JSON.parse(data))),
    close: vi.fn(),
  }
  const client = {}
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = client
      1 = server
    },
  )
  const NativeResponse = Response
  vi.stubGlobal(
    'Response',
    class extends NativeResponse {
      constructor(
        body: BodyInit | null,
        readonly init: ResponseInit,
      ) {
        super(body, init?.status === 101 ? undefined : init)
      }
    },
  )
  try {
    const response = await upgradeCursors(upgrade('viewer'))
    expect(response).toMatchObject({ init: { status: 101, webSocket: client } })
    expect(server.accept).toHaveBeenCalledOnce()
    expect(frames).toEqual([{ kind: 'ready' }])
    events.emit('message', { data: JSON.stringify(position) })
    await vi.waitFor(() => expect(peer.events.at(-1)).toMatchObject({ anchor }))
    peer.report(position)
    await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({ kind: 'batch', events: [{ anchor }] }))
    events.emit('message', { data: new ArrayBuffer(1) })
    expect(server.close).toHaveBeenCalledWith(4400, undefined)
  } finally {
    events.emit('close', { code: 1000, reason: '' })
    peer.close()
  }
})
