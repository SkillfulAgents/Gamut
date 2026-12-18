// @libsql-must-pass
// The thread routes with the service behind them: only the agent's actor is a stand-in.
// The unread flags come from the real notification and unread-mark tables.
// What a thread is once created (its copy, its registration, who hears of it) is checked
// on a real actor in session-thread-service.test.ts: here, who may ask and how refusals are answered.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono, type Context, type Next } from 'hono'
import { perTestDatabase } from '@shared/lib/db/testing/per-test-database'
import { ContainerNotFoundError } from '@shared/lib/container/types'
import type { ThreadForkBoundary } from '@shared/lib/services/thread-fork-boundary'
import type { SessionMetadata } from '@shared/lib/types/agent'

const database = perTestDatabase()
vi.mock('@shared/lib/db', () => ({ get db() { return database.db } }))

const state = vi.hoisted(() => ({ agent: null as unknown, authMode: false, deviceId: null as string | null }))
vi.mock('../middleware/auth', () => {
  const allow = (...roles: string[]) => () => async (c: Context, next: Next) =>
    roles.includes(c.req.header('x-test-role') ?? '') ? next() : c.json({ error: 'Forbidden' }, 403)
  return {
    AgentRead: allow('viewer', 'user'),
    AgentUser: allow('user'),
    getResolvedAgent: () => state.agent,
    getRequestDeviceId: () => state.deviceId,
  }
})
vi.mock('@shared/lib/auth/config', () => ({ getCurrentUserId: (c: Context) => c.req.header('x-test-user') ?? 'alice' }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => state.authMode }))
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: vi.fn() } }))
vi.mock('@shared/lib/services/session-deletion', () => ({ deleteSessionAndRecords: vi.fn(async () => true) }))

import { globalFeed } from '@shared/lib/notifications/global-feed'
import { createNotification } from '@shared/lib/services/notification-service'
import { deleteSessionAndRecords } from '@shared/lib/services/session-deletion'
import { markSessionUnread } from '@shared/lib/services/session-unread-service'
import { sessionThreadRoutes } from './session-threads'

const app = new Hono().route('/api/agents', sessionThreadRoutes)

const PARENT = 'parent-1'
const ANCHOR = '7c0e6f1a-2b3c-4d5e-8f60-718293a4b5c6'
const BOUNDARY = '8d1f7a2b-3c4d-4e5f-9a71-8293a4b5c6d7'
const COPY = '9e208b3c-4d5e-4f60-ab82-93a4b5c6d7e8'

/** The agent's actor: one parent session, and whatever threads a test gives it. */
function stubAgent() {
  const metadata: Record<string, SessionMetadata> = { [PARENT]: { name: 'Planning', model: 'claude-sonnet-5', effort: 'high', llmProviderId: 'conn-1' } }
  const agent = {
    slug: 'sales',
    metadata,
    boundary: { kind: 'found', upToMessageId: BOUNDARY, anchorText: 'Ship on Friday.', endsAtUnansweredRequest: false } as ThreadForkBoundary,
    threads: [] as { id: string; anchorMessageUuid: string; name: string; createdAt: Date; lastActivityAt: Date; agentSlug: string }[],
    activeSessionIds: [] as string[],
    awaitingSessionIds: [] as string[],
    sessions: {
      getWithMetadata: vi.fn(async (id: string) => (id in metadata ? { session: { id }, metadata: metadata[id] } : null)),
      threads: vi.fn(async (_parentSessionId: string) => agent.threads),
      fork: vi.fn(async (_sessionId: string, _upToMessageId: string): Promise<{ id: string } | null> => ({ id: COPY })),
      register: vi.fn(async (_id: string, _name: string, _metadata: Partial<SessionMetadata>) => {}),
      deferNaming: vi.fn(async (_id: string) => {}),
    },
    messages: {
      threadForkBoundary: vi.fn(async (_sessionId: string, _anchor: string) => agent.boundary),
      broadcastEvent: vi.fn(async (_sessionId: string, _event: unknown) => {}),
    },
    container: { start: vi.fn(async () => {}) },
    live: async () => ({ activeSessionIds: agent.activeSessionIds, awaitingSessionIds: agent.awaitingSessionIds }),
  }
  return agent
}

let agent: ReturnType<typeof stubAgent>

beforeEach(() => {
  vi.clearAllMocks()
  agent = stubAgent()
  state.agent = agent
  state.authMode = false
  state.deviceId = null
})

const list = (sessionId = PARENT, headers: Record<string, string> = { 'x-test-role': 'viewer' }) =>
  app.request(`/api/agents/sales/sessions/${sessionId}/threads`, { headers })

const create = (body: unknown, sessionId = PARENT, role = 'user') =>
  app.request(`/api/agents/sales/sessions/${sessionId}/threads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-role': role },
    body: JSON.stringify(body),
  })

const thread = (id: string, lastActivityAt: string) =>
  ({ id, agentSlug: 'sales', name: `About ${id}`, anchorMessageUuid: `anchor-${id}`, createdAt: new Date('2026-01-01T00:00:00Z'), lastActivityAt: new Date(lastActivityAt) })

describe('GET /api/agents/:id/sessions/:sessionId/threads', () => {
  it('lists the session\'s threads newest activity first, with live state', async () => {
    agent.threads = [thread('old', '2026-01-02T00:00:00Z'), thread('new', '2026-01-05T00:00:00Z'), thread('mid', '2026-01-03T00:00:00Z')]
    agent.activeSessionIds = ['new']
    agent.awaitingSessionIds = ['mid']

    const response = await list()

    expect(response.status).toBe(200)
    expect(agent.sessions.threads).toHaveBeenCalledWith(PARENT)
    expect(await response.json()).toEqual({
      threads: [
        { id: 'new', anchorMessageUuid: 'anchor-new', name: 'About new', createdAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-05T00:00:00.000Z', isActive: true, isAwaitingInput: false, hasUnread: false },
        { id: 'mid', anchorMessageUuid: 'anchor-mid', name: 'About mid', createdAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-03T00:00:00.000Z', isActive: false, isAwaitingInput: true, hasUnread: false },
        { id: 'old', anchorMessageUuid: 'anchor-old', name: 'About old', createdAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-02T00:00:00.000Z', isActive: false, isAwaitingInput: false, hasUnread: false },
      ],
    })
  })

  it('marks a thread unread from the viewer\'s own unread notifications and marks, as a session row is', async () => {
    agent.threads = [thread('notified', '2026-01-04T00:00:00Z'), thread('marked', '2026-01-03T00:00:00Z'), thread('read', '2026-01-02T00:00:00Z'), thread('bobs', '2026-01-01T00:00:00Z')]
    await createNotification({ type: 'session_complete', agentSlug: 'sales', sessionId: 'notified', title: 't', body: 'b' })
    await markSessionUnread('sales', 'marked', 'alice')
    await markSessionUnread('sales', 'bobs', 'bob')
    // Another agent's session with the same id says nothing about this one.
    await createNotification({ type: 'session_complete', agentSlug: 'other', sessionId: 'read', title: 't', body: 'b' })

    const unread = async (user: string) => {
      const body = await (await list(PARENT, { 'x-test-role': 'viewer', 'x-test-user': user })).json() as { threads: { id: string; hasUnread: boolean }[] }
      return body.threads.filter((t) => t.hasUnread).map((t) => t.id)
    }
    expect(await unread('alice')).toEqual(['notified', 'marked'])
    expect(await unread('bob')).toEqual(['notified', 'bobs'])
  })

  it('answers an empty list for a session without threads', async () => {
    expect(await (await list()).json()).toEqual({ threads: [] })
  })

  it('answers 404 for an unknown session, and for a thread: a thread has no threads', async () => {
    agent.metadata['thread-1'] = { thread: { parentSessionId: PARENT, anchorMessageUuid: ANCHOR } }

    for (const sessionId of ['nope', 'thread-1']) {
      const response = await list(sessionId)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Session not found' })
    }
    expect(agent.sessions.threads).not.toHaveBeenCalled()
  })

  it('needs read access', async () => {
    expect((await list(PARENT, {})).status).toBe(403)
  })
})

describe('POST /api/agents/:id/sessions/:sessionId/threads', () => {
  it('answers 201 with the thread it opened: the parent copied through the message\'s turn, then registered as its thread', async () => {
    const response = await create({ anchorMessageUuid: ANCHOR })

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ id: COPY, anchorMessageUuid: ANCHOR, name: 'Ship on Friday.' })
    expect(agent.sessions.fork).toHaveBeenCalledWith(PARENT, BOUNDARY)
    expect(agent.sessions.register).toHaveBeenCalledWith(COPY, 'Ship on Friday.', expect.objectContaining({ thread: { parentSessionId: PARENT, anchorMessageUuid: ANCHOR } }))
    expect(agent.sessions.fork.mock.invocationCallOrder[0]).toBeLessThan(agent.sessions.register.mock.invocationCallOrder[0]!)
    expect(deleteSessionAndRecords).not.toHaveBeenCalled()
    // A session list that read the copy before it was registered reads again; the parent's viewers read its threads.
    expect(globalFeed.publish).toHaveBeenCalledWith({ type: 'session_updated', agentSlug: 'sales', sessionId: COPY })
    expect(agent.messages.broadcastEvent).toHaveBeenCalledWith(PARENT, { type: 'threads_updated' })
  })

  it('records who opened it, in auth mode only', async () => {
    state.deviceId = 'phone-1'
    await create({ anchorMessageUuid: ANCHOR })
    expect(agent.sessions.register.mock.calls[0]![2]).not.toHaveProperty('createdByUserId')
    expect(agent.sessions.register.mock.calls[0]![2]).not.toHaveProperty('createdByDeviceId')

    state.authMode = true
    await create({ anchorMessageUuid: ANCHOR })

    expect(agent.sessions.register).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), expect.objectContaining({
      createdByUserId: 'alice', createdByDeviceId: 'phone-1',
    }))
  })

  it('names the thread plainly when the message has no text to name it by', async () => {
    agent.boundary = { kind: 'found', upToMessageId: BOUNDARY, anchorText: '', endsAtUnansweredRequest: false }
    expect(await (await create({ anchorMessageUuid: ANCHOR })).json()).toMatchObject({ name: 'Thread' })
  })

  it('answers 404 for an unknown session or a thread, without reading or waking anything', async () => {
    agent.metadata['thread-1'] = { thread: { parentSessionId: PARENT, anchorMessageUuid: ANCHOR } }

    for (const sessionId of ['nope', 'thread-1']) {
      const response = await create({ anchorMessageUuid: ANCHOR }, sessionId)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Session not found' })
    }
    expect(agent.messages.threadForkBoundary).not.toHaveBeenCalled()
    expect(agent.container.start).not.toHaveBeenCalled()
  })

  it('answers 404 when the message is not in the session', async () => {
    agent.boundary = { kind: 'anchor-missing' }

    const response = await create({ anchorMessageUuid: ANCHOR })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Message not found' })
    expect(agent.container.start).not.toHaveBeenCalled()
  })

  it('answers 409 while the answer is still being written, without waking the agent', async () => {
    agent.boundary = { kind: 'not-ready' }

    const response = await create({ anchorMessageUuid: ANCHOR })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: expect.stringContaining('finish') })
    expect(agent.container.start).not.toHaveBeenCalled()
    expect(agent.sessions.register).not.toHaveBeenCalled()
    expect(agent.sessions.fork).not.toHaveBeenCalled()
  })

  /** No copy was made, so there is nothing to register, remove or announce. */
  const expectNoThread = () => {
    expect(agent.sessions.register).not.toHaveBeenCalled()
    expect(deleteSessionAndRecords).not.toHaveBeenCalled()
    expect(globalFeed.publish).not.toHaveBeenCalled()
    expect(agent.messages.broadcastEvent).not.toHaveBeenCalled()
  }

  it('answers 409 on an agent image from before the fork through a message, and makes no thread', async () => {
    agent.sessions.fork.mockResolvedValue(null)

    const response = await create({ anchorMessageUuid: ANCHOR })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Restart the agent to enable threads' })
    expect(agent.sessions.fork).toHaveBeenCalledTimes(1)
    expectNoThread()
  })

  it('answers 404 when the container no longer has the session, and makes no thread', async () => {
    agent.sessions.fork.mockRejectedValue(new ContainerNotFoundError('Session not found'))

    expect((await create({ anchorMessageUuid: ANCHOR })).status).toBe(404)
    expectNoThread()
  })

  it('makes no thread when the copy fails', async () => {
    agent.sessions.fork.mockRejectedValue(new Error('disk full'))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await create({ anchorMessageUuid: ANCHOR })
    vi.restoreAllMocks()

    expect(response.status).toBe(500)
    expectNoThread()
  })

  it('removes the copy when it cannot be registered as a thread, even if removing it fails too', async () => {
    agent.sessions.register.mockRejectedValue(new Error('index write failed'))
    vi.mocked(deleteSessionAndRecords).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('Container did not drop session'))
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const responses = [await create({ anchorMessageUuid: ANCHOR }), await create({ anchorMessageUuid: ANCHOR })]
    vi.restoreAllMocks()

    expect(responses.map((response) => response.status)).toEqual([500, 500])
    expect(vi.mocked(deleteSessionAndRecords).mock.calls).toEqual([['sales', COPY], ['sales', COPY]])
    expect(agent.sessions.deferNaming).not.toHaveBeenCalled()
    expect(globalFeed.publish).not.toHaveBeenCalled()
    expect(agent.messages.broadcastEvent).not.toHaveBeenCalled()
  })

  it.each([undefined, {}, { anchorMessageUuid: '' }, { anchorMessageUuid: 7 }, { anchorMessageUuid: ANCHOR, name: 'mine' }])('answers 400 for the body %j', async (body) => {
    expect((await create(body)).status).toBe(400)
    expect(agent.sessions.getWithMetadata).not.toHaveBeenCalled()
  })

  it('needs user access: a viewer cannot open a thread', async () => {
    expect((await create({ anchorMessageUuid: ANCHOR }, PARENT, 'viewer')).status).toBe(403)
  })
})
