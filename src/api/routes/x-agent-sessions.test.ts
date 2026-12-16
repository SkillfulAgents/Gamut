import { randomUUID } from 'node:crypto'
import { referenceSuffix } from '@shared/lib/utils/side-chat-reference'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({
  validateProxyToken: async (token: string) => (token === 'agent-token' ? 'agent' : token === 'other-token' ? 'other' : null),
}))

const findReference = vi.hoisted(() => vi.fn())
const readTurns = vi.hoisted(() => vi.fn())
const discussion = vi.hoisted(() => vi.fn())
vi.mock('@shared/lib/session-threads/thread-service', () => ({
  getThread: discussion, threadReplyPage: async () => ({ replies: [] }),
}))

// Each agent's sessions, as its actor would answer for them.
interface FakeSession { sideChat?: boolean | { parentSessionId: string; discussionId: string; anchorMessageUuid: string }; name?: string; live?: 'active' | 'awaiting'; registeredOnly?: boolean }
const agents = vi.hoisted(() => ({ sessions: {} as Record<string, Record<string, FakeSession>>, renamed: [] as string[][] }))
vi.mock('@shared/lib/agent-actor', () => ({
  agents: {
    require: (slug: string) => {
      const own = () => (agents.sessions[slug] ??= {})
      return {
        slug,
        live: async () => ({
          activeSessionIds: Object.keys(own()).filter(id => own()[id].live === 'active'),
          awaitingSessionIds: Object.keys(own()).filter(id => own()[id].live === 'awaiting'),
        }),
        messages: { findLastEntry: findReference, sideChatTurns: readTurns },
        sessions: {
          summary: async () => ({
            metadata: own(),
            sessionIds: Object.keys(own()).filter(id => !own()[id].sideChat && !own()[id].registeredOnly),
          }),
          metadata: async (id: string) => own()[id],
          readMetadata: async (parent: string) => Object.fromEntries(Object.entries(own()).filter(([, row]) =>
            typeof row.sideChat === 'object' && row.sideChat.parentSessionId === parent)),
          isKnown: async (id: string, opts?: { excludeSideChats: boolean }) => Object.hasOwn(own(), id) && !(opts?.excludeSideChats && own()[id].sideChat),
          exists: async (id: string) => Object.hasOwn(own(), id) && !own()[id].registeredOnly,
          isRegistered: async (id: string) => Object.hasOwn(own(), id),
          rename: async (id: string, name: string) => {
            own()[id].name = name
            agents.renamed.push([slug, id, name])
          },
        },
      }
    },
  },
}))
const deleted = vi.hoisted(() => ({ calls: [] as string[][] }))
vi.mock('@shared/lib/services/session-deletion', () => ({
  deleteSessionAndRecords: async (slug: string, id: string) => {
    deleted.calls.push([slug, id])
    return delete agents.sessions[slug]?.[id]
  },
}))

const { default: router } = await import('./x-agent-sessions')
const app = new Hono().route('/api/x-agent/sessions', router)

const call = (method: string, path: string, body?: unknown, token: string | null = 'agent-token') =>
  app.request(`/api/x-agent/sessions${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })

beforeEach(() => {
  agents.sessions = {
    agent: { s1: { name: 'Quarterly numbers' }, s2: {}, running: { name: 'In progress', live: 'active' }, waiting: { live: 'awaiting' }, pending: { name: 'Not started', registeredOnly: true } },
    other: { s1: { name: 'Another agent\'s session' }, theirs: { name: 'Private' } },
  }
  agents.renamed = []
  deleted.calls = []
})

describe('authentication', () => {
  it('refuses every route without a valid agent token', async () => {
    for (const [method, path, body] of [['GET', ''], ['PATCH', '/s1', { name: 'X' }], ['DELETE', '/s1']] as const) {
      expect((await call(method, path, body, null)).status).toBe(401)
      expect((await call(method, path, body, 'stale')).status).toBe(401)
    }
    expect(agents.renamed).toEqual([])
    expect(deleted.calls).toEqual([])
  })
})

describe('GET /', () => {
  it('keeps side chats out of history and ordinary management operations', async () => {
    agents.sessions.agent.child = { sideChat: true, name: 'Hidden question' }
    const index = await (await call('GET', '')).json()
    expect(index.sessionIds).not.toContain('child')
    expect(index.names).not.toHaveProperty('child')
    expect((await call('PATCH', '/child', { name: 'Ordinary' })).status).toBe(404)
    expect((await call('DELETE', '/child')).status).toBe(404)
    expect(agents.renamed).toEqual([])
    expect(deleted.calls).toEqual([])
  })

  it('answers the names of the caller\'s own sessions, and nothing else about them', async () => {
    const res = await call('GET', '')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      sessionIds: ['s1', 's2', 'running', 'waiting'],
      names: { s1: 'Quarterly numbers', running: 'In progress', pending: 'Not started' },
    })
  })

  it('answers each agent its own', async () => {
    expect(await (await call('GET', '', undefined, 'other-token')).json()).toEqual({
      sessionIds: ['s1', 'theirs'],
      names: { s1: 'Another agent\'s session', theirs: 'Private' },
    })
  })
})

describe('PATCH /:sessionId', () => {
  it('renames one of the caller\'s sessions through the actor', async () => {
    const res = await call('PATCH', '/s2', { name: '  Pricing decision  ' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 's2', name: 'Pricing decision' })
    expect(agents.renamed).toEqual([['agent', 's2', 'Pricing decision']])
  })

  it('renames a session that is running', async () => {
    expect((await call('PATCH', '/running', { name: 'Renamed mid-turn' })).status).toBe(200)
  })

  it('answers 404 for a session that is not the caller\'s, and leaves the other agent\'s alone', async () => {
    const res = await call('PATCH', '/theirs', { name: 'Taken over' })

    expect(res.status).toBe(404)
    expect(agents.renamed).toEqual([])
    expect(agents.sessions.other.theirs.name).toBe('Private')
  })

  it('renames only its own session when another agent has one with the same id', async () => {
    await call('PATCH', '/s1', { name: 'Mine, renamed' })

    expect(agents.sessions.agent.s1.name).toBe('Mine, renamed')
    expect(agents.sessions.other.s1.name).toBe('Another agent\'s session')
  })

  it.each([
    ['an empty name', { name: '   ' }],
    ['a name that is too long', { name: 'x'.repeat(201) }],
    ['a name that is not text', { name: 42 }],
    ['no name', {}],
    ['a field that is not the name', { name: 'Fine', createdByUserId: 'someone-else' }],
    ['a field that is not the name', { name: 'Fine', isScheduledExecution: false }],
    ['a body that is not JSON', '{ not json'],
  ])('refuses %s and renames nothing', async (_what, body) => {
    expect((await call('PATCH', '/s1', body)).status).toBe(400)
    expect(agents.renamed).toEqual([])
  })
})

describe('DELETE /:sessionId', () => {
  it('deletes one of the caller\'s sessions, with what the host keeps about it', async () => {
    const res = await call('DELETE', '/s1')

    expect(res.status).toBe(204)
    expect(deleted.calls).toEqual([['agent', 's1']])
    expect(agents.sessions.other.s1).toBeDefined()
  })

  it.each(['active', 'awaiting'] as const)('protects an idle parent while a thread is %s', async live => {
    agents.sessions.agent.child = {
      sideChat: { parentSessionId: 's1', discussionId: 'discussion', anchorMessageUuid: 'anchor' },
      live,
    }
    expect((await call('DELETE', '/s1')).status).toBe(409)
    expect(deleted.calls).toEqual([])
    expect((await call('DELETE', '/s2')).status).toBe(204)
  })

  it('deletes a registration that never got a transcript', async () => {
    expect((await call('DELETE', '/pending')).status).toBe(204)
    expect(deleted.calls).toEqual([['agent', 'pending']])
  })

  it.each([['running', 'the session it is running in, or any other running one'], ['waiting', 'a session waiting for a person']])(
    'refuses to delete %s: %s',
    async (id) => {
      const res = await call('DELETE', `/${id}`)

      expect(res.status).toBe(409)
      expect(deleted.calls).toEqual([])
      expect(agents.sessions.agent[id]).toBeDefined()
    },
  )

  it('answers 404 for a session that is not the caller\'s, and deletes nothing', async () => {
    expect((await call('DELETE', '/theirs')).status).toBe(404)
    expect((await call('DELETE', '/never-existed')).status).toBe(404)
    expect(deleted.calls).toEqual([])
    expect(agents.sessions.other.theirs).toBeDefined()
  })
})

it('reads the posted live link under its own parent and ignores alternate discussion IDs', async () => {
  const messageUuid = randomUUID()
  const discussionId = randomUUID()
  const anchorMessageUuid = randomUUID()
  discussion.mockResolvedValue({ anchorMessageUuid, childId: 'child' })
  agents.sessions.agent.child = { sideChat: { parentSessionId: 's1', discussionId, anchorMessageUuid } }
  const text = 'Please review' + referenceSuffix({
    version: 2, discussionId, parentSessionId: 's1', messageUuid,
    title: 'Topic', anchorMessageUuid,
  })
  findReference.mockResolvedValue({ type: 'user', uuid: messageUuid, message: { content: text } })
  readTurns.mockResolvedValue([{ type: 'assistant', uuid: randomUUID(), text: 'Earlier reply' }])
  const path = '/s1/side-chat-references/' + messageUuid
  expect((await call('GET', path, undefined, null)).status).toBe(401)
  expect((await call('GET', path.replace('/s1/', '/s2/'))).status).toBe(404)
  expect((await call('GET', path + '?before=invalid')).status).toBe(400)
  expect(readTurns).not.toHaveBeenCalled()
  expect((await call('GET', path + '?discussionId=' + randomUUID())).status).toBe(200)
  expect(readTurns).toHaveBeenCalledExactlyOnceWith('child', 's1', undefined, undefined, true)
  expect(discussion).toHaveBeenCalledWith({ agentSlug: 'agent', sessionId: 's1', discussionId })

  const answer = randomUUID()
  readTurns.mockResolvedValueOnce([{ type: 'assistant', uuid: answer, text: 'latest', textStart: 7 }])
  const page = await (await call('GET', path)).json()
  expect(page.before).toBe('end:' + answer + ':7')
  readTurns.mockResolvedValueOnce([{ type: 'assistant', uuid: answer, text: 'earlier', textStart: 0 }])
  const continuation = path + '?before=' + encodeURIComponent(page.before)
  expect(await (await call('GET', continuation)).json()).toMatchObject({ turns: [{ uuid: answer, text: 'earlier' }] })
  expect(readTurns).toHaveBeenLastCalledWith('child', 's1', undefined, { uuid: answer, textEnd: 7 }, true)
  findReference.mockResolvedValue(null)
  expect((await call('GET', continuation)).status).toBe(404)
  expect((await call('GET', path)).status).toBe(404)
})
