import { appendMentions } from '@shared/lib/utils/mentions'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import type { SessionMetadataMap } from '@shared/lib/types/agent'
import { installSideChatRoutes } from './session-side-chats'

const senders = vi.hoisted(() =>
  vi.fn(
    async (_agent: string, _session: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { kind: 'person', id: 'user-a', name: 'Alex' }])),
  ),
)
vi.mock('@shared/lib/services/message-author-annotation-service', () => ({ transcriptSenders: senders }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
vi.mock('@shared/lib/services/message-author', () => ({ insertMessageAuthorBestEffort: vi.fn() }))
vi.mock('@shared/lib/services/session-name', () => ({ generateSessionName: async () => '' }))

vi.mock('@shared/lib/services/session-participants-service', () => ({
  getSessionRosters: vi.fn(async () => new Map()),
}))

vi.mock('@shared/lib/services/agent-members-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/services/agent-members-service')>()),
  listAgentMembers: vi.fn(async () => [{ id: 'teammate' }]),
}))

function fixture() {
  const app = new Hono<{
    Variables: {
      user: { id: string; name: string }
      agentId: string
      agentRecord: unknown
      resolvedAgentRole: { userId: string; agentSlug: string; role: string | null }
    }
  }>()
  const requestId = randomUUID()
  const anchorMessageUuid = randomUUID()
  const initialMessageUuid = randomUUID()
  const creationSetup = { requestId, userId: 'user-a', initialMessageUuid }
  const sideChat = { parentSessionId: 'parent', anchorMessageUuid, pending: false }
  const rows: SessionMetadataMap = {
    parent: { name: 'Parent' },
    other: { name: 'Other' },
    child: { name: 'Child', sideChat, creationSetup },
    pending: { sideChat: { ...sideChat, pending: true } },
  }
  const turns = vi.fn(async () => [
    { uuid: initialMessageUuid, type: 'user' as const, timestamp: new Date().toISOString(), text: 'Question' },
  ])
  const fake = createFakeAgentActor('scout', {
    sessions: {
      notifySideChat: vi.fn(async () => {}),
      markSideChatRead: async (_id, _parentId, _userId, uuid) => uuid === initialMessageUuid,
      isSideChat: async (id) => !!rows[id]?.sideChat,
      isKnown: async (id) => Boolean(rows[id]),
      metadata: async (id) => rows[id] ?? null,
      readMetadata: async () => rows,
      rename: async (id, name) => {
        rows[id].name = name
      },
    },
    messages: { sideChatTurns: turns },
    locks: { acquire: async () => 'test-token', release: async () => {} },
  })
  const actor = createFakeRegistry([fake]).get('scout')
  Object.assign(actor, { live: async () => ({ activeSessionIds: [], awaitingSessionIds: [] }) })
  let role: 'viewer' | 'user' | null = 'user'
  app.use('*', async (c, next) => {
    c.set('user', { id: 'user-a', name: 'Alex' })
    c.set('agentId', 'scout')
    c.set('agentRecord', actor)
    c.set('resolvedAgentRole', { userId: 'user-a', agentSlug: 'scout', role })
    return next()
  })
  const send = vi.fn(async () => new Response('ok'))
  const stop = vi.fn(async () => new Response('ok'))
  const prepare = vi.fn(async () => ({ name: 'Test', create: { initialMessage: 'Why?' } }))
  const routes = new Hono()
  installSideChatRoutes(routes, { send, stop, prepare })
  routes.post('/:id/sessions/:parentId/side-chats/:sessionId/answer-question', (c) =>
    c.json({ target: c.req.param('sessionId') }),
  )
  app.route('/', routes)
  app.get('/:id/sessions/:sessionId/raw-log', (c) => c.text('unfiltered'))
  const request = (path: string, method = 'GET', data?: unknown) =>
    app.request('/scout/sessions/' + path, {
      method,
      body: data ? JSON.stringify(data) : undefined,
      headers: { 'content-type': 'application/json' },
    })
  return {
    request,
    initialMessageUuid,
    rows,
    send,
    stop,
    turns,
    prepare,
    anchorMessageUuid,
    requestId,
    setRole(value: typeof role) {
      role = value
    },
  }
}

it('uses the current role on every request and exposes only committed children', async () => {
  const { request, setRole, turns, send, stop } = fixture()
  setRole('viewer')
  const list = await request('parent/side-chats')
  expect(list.status).toBe(200)
  expect(await list.json()).toMatchObject({
    chats: [{ id: 'child', name: 'Child', anchorMessageUuid: expect.any(String) }],
  })
  expect(turns).not.toHaveBeenCalled()
  const childPage = await request('parent/side-chats/child/messages')
  expect(childPage.status).toBe(200)
  expect(await childPage.json()).toMatchObject({ turns: [{ sender: { kind: 'person', id: 'user-a' } }] })
  expect(senders).toHaveBeenCalledWith('scout', 'child', [expect.any(String)])
  expect((await request('parent/side-chats/child/messages?before=invalid')).status).toBe(400)
  for (const [path, method] of [
    ['', 'POST'],
    ['/child', 'PATCH'],
    ['/child/messages', 'POST'],
    ['/child/interrupt', 'POST'],
  ]) {
    expect((await request('parent/side-chats' + path, method)).status).toBe(403)
  }
  setRole(null)
  expect((await request('parent/side-chats/child/messages')).status).toBe(403)
  expect(turns).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
})

it('refuses ordinary transcript access, nested roots, wrong parents and missing or pending children', async () => {
  const { request, turns, send } = fixture()
  expect((await request('child/raw-log')).status).toBe(404)
  expect((await request('parent/raw-log')).status).toBe(200)
  expect((await request('child/side-chats')).status).toBe(404)
  for (const path of [
    'other/side-chats/child',
    'parent/side-chats/parent',
    'parent/side-chats/pending',
    'parent/side-chats/missing',
  ]) {
    expect((await request(path + '/messages')).status).toBe(404)
    expect((await request(path + '/messages', 'POST', { content: 'No' })).status).toBe(404)
  }
  expect(turns).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

it('dispatches send, rename and interrupt only to the selected child', async () => {
  const { request, rows, send, stop } = fixture()
  const base = 'parent/side-chats/child'
  expect((await request(base + '/messages', 'POST', { content: 'Hello' })).status).toBe(200)
  expect((await request(base, 'PATCH', { name: '  New name ' })).status).toBe(200)
  expect((await request(base + '/interrupt', 'POST')).status).toBe(200)
  expect(send).toHaveBeenCalledWith(expect.anything(), 'child')
  expect(stop).toHaveBeenCalledWith(expect.anything(), 'child')
  expect(rows.child.name).toBe('New name')
  expect(rows.parent.name).toBe('Parent')
})

it('rejects client-provided lineage, malformed runtime options and forged senders before startup', async () => {
  const { request, requestId, anchorMessageUuid, prepare } = fixture()
  const data = { requestId, anchorMessageUuid, message: 'Why?' }
  for (const extra of [{ userId: 'other' }, { sourceBoundaryUuid: randomUUID() }, { model: 42 }, { message: '  ' }]) {
    expect((await request('parent/side-chats', 'POST', { ...data, ...extra })).status).toBe(400)
  }
  expect(prepare).not.toHaveBeenCalled()
  const replay = await request('parent/side-chats', 'POST', { ...data, model: 'chosen' })
  expect(prepare).toHaveBeenCalledWith(
    expect.anything(),
    data.message,
    expect.anything(),
    expect.objectContaining({ model: 'chosen' }),
  )
  expect(replay.status).toBe(200)
  expect(await replay.json()).toMatchObject({ id: 'child', replayed: true })
})

it('validates drawer filters and scopes the read receipt to the current user and child', async () => {
  const { request, setRole, initialMessageUuid } = fixture()
  setRole('viewer')
  for (const query of ['limit=0', 'limit=101', 'anchorMessageUuid=bogus', 'cursor=..%2fother']) {
    expect((await request('parent/side-chats?' + query)).status).toBe(400)
  }
  const body = { throughMessageUuid: initialMessageUuid }
  const mark = (payload: object) => request('parent/side-chats/child/read', 'POST', payload)
  expect((await mark(body)).status).toBe(200)
  expect((await mark({ ...body, userId: 'other' })).status).toBe(400)
  expect((await mark({ throughMessageUuid: randomUUID() })).status).toBe(409)
  expect((await request('other/side-chats/child/read', 'POST', body)).status).toBe(404)
  expect((await request('parent/side-chats/child', 'DELETE')).status).toBe(403)
})

it('binds shared input handlers to the selected committed child within its actual parent', async () => {
  const { request } = fixture()
  const answer = (path: string) => request(path + '/answer-question', 'POST', {})
  expect(await (await answer('parent/side-chats/child')).json()).toEqual({ target: 'child' })
  expect((await answer('parent/side-chats/pending')).status).toBe(404)
  expect((await answer('other/side-chats/child')).status).toBe(404)
  expect((await answer('parent/side-chats/other')).status).toBe(404)
})

it('validates tagged members on the first send before preparing or replaying it', async () => {
  const { request, anchorMessageUuid, requestId, prepare } = fixture()
  const post = (id: string) =>
    request('parent/side-chats', 'POST', {
      requestId,
      anchorMessageUuid,
      message: appendMentions('Check with @Ana', [{ kind: 'user', id, name: 'Ana' }]),
    })
  expect((await post('outsider')).status).toBe(400)
  expect(prepare).not.toHaveBeenCalled()
  expect((await post('teammate')).status).toBe(200)
})
