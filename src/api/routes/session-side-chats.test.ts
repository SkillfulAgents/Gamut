import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import type { SessionMetadataMap } from '@shared/lib/types/agent'
import { AgentUser } from '../middleware/auth'
import { installSideChatRoutes, sessionActionPaths } from './session-side-chats'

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
  const messages = [{ id: initialMessageUuid, type: 'user' as const, createdAt: new Date(), content: { text: 'Question' }, toolCalls: [] }]
  const page = vi.fn(async () => ({ messages, nextCursor: null }))
  const delta = vi.fn(async () => ({ messages, anchor: initialMessageUuid }))
  const annotate = vi.fn(async () => {})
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
    messages: { page, delta, findLastEntry: async () => null },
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
  const routes = new Hono()
  installSideChatRoutes(routes, annotate)
  routes.on('POST', sessionActionPaths('answer-question'), AgentUser(), (c) =>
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
    page,
    delta,
    annotate,
    anchorMessageUuid,
    requestId,
    setRole(value: typeof role) {
      role = value
    },
  }
}

it('uses the current role on every request and exposes only committed children', async () => {
  const { request, setRole, page, delta, annotate } = fixture()
  setRole('viewer')
  const list = await request('parent/side-chats')
  expect(list.status).toBe(200)
  expect(await list.json()).toMatchObject({
    chats: [{ id: 'child', name: 'Child', anchorMessageUuid: expect.any(String) }],
  })
  expect(page).not.toHaveBeenCalled()
  const childPage = await request('parent/side-chats/child/messages?limit=10&media=ref')
  expect(childPage.status).toBe(200)
  expect(await childPage.json()).toMatchObject({ messages: [{ content: { text: 'Question' } }], nextCursor: null })
  expect(page).toHaveBeenCalledWith('child', expect.objectContaining({ parentSessionId: 'parent', limit: 10, media: 'ref' }))
  expect(annotate).toHaveBeenCalledWith(expect.any(Array), expect.anything(), 'child')
  expect((await request('parent/side-chats/child/messages?after=last')).status).toBe(200)
  expect(delta).toHaveBeenCalledWith('child', expect.objectContaining({ parentSessionId: 'parent', after: 'last' }))
  expect((await request('parent/side-chats/child/messages?cursor=old&after=last')).status).toBe(400)
  for (const [path, method] of [
    ['/child', 'PATCH'],
    ['/child/answer-question', 'POST'],
  ]) {
    expect((await request('parent/side-chats' + path, method)).status).toBe(403)
  }
  setRole(null)
  expect((await request('parent/side-chats/child/messages')).status).toBe(403)
  expect(page).toHaveBeenCalledTimes(1)
})

it('refuses ordinary transcript access, nested roots, wrong parents and missing or pending children', async () => {
  const { request, page } = fixture()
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
  expect(page).not.toHaveBeenCalled()
})

it('dispatches rename only to the selected child', async () => {
  const { request, rows } = fixture()
  const base = 'parent/side-chats/child'
  expect((await request(base + '/messages', 'POST', { content: 'Hello' })).status).toBe(404)
  expect((await request(base, 'PATCH', { name: '  New name ' })).status).toBe(200)
  expect(rows.child.name).toBe('New name')
  expect((await request(base, 'DELETE')).status).toBe(404)
  expect(rows.parent.name).toBe('Parent')
})

it('removes direct agent creation and send routes, including attempts to force a model or query', async () => {
  const { request, requestId, anchorMessageUuid } = fixture()
  expect((await request('parent/side-chats', 'POST', { requestId, anchorMessageUuid, message: 'Hi', model: 'chosen' })).status).toBe(404)
  expect((await request('parent/side-chats/child/messages', 'POST', { content: 'Hi', shouldQuery: true })).status).toBe(404)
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
  expect((await request('parent/side-chats/child', 'DELETE')).status).toBe(404)
})

it('binds shared input handlers to the selected committed child within its actual parent', async () => {
  const { request } = fixture()
  const answer = (path: string) => request(path + '/answer-question', 'POST', {})
  expect(await (await answer('parent/side-chats/child')).json()).toEqual({ target: 'child' })
  expect((await answer('parent/side-chats/pending')).status).toBe(404)
  expect((await answer('other/side-chats/child')).status).toBe(404)
  expect((await answer('parent/side-chats/other')).status).toBe(404)
})
