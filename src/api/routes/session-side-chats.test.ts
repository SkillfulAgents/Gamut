import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import type { SessionMetadataMap } from '@shared/lib/types/agent'
import { AgentUser } from '../middleware/auth'
import { installSideChatRoutes, threadActions, type SessionActionEnv } from './session-side-chats'

vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
vi.mock('@shared/lib/services/message-author', () => ({ insertMessageAuthorBestEffort: vi.fn() }))
vi.mock('@shared/lib/services/session-name', () => ({ generateSessionName: async () => '' }))

vi.mock('@shared/lib/services/agent-members-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/services/agent-members-service')>()),
  listAgentMembers: vi.fn(async () => [{ id: 'teammate' }]),
}))

function fixture(options: { webBuild?: boolean } = {}) {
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
  const sideChat = { discussionId: crypto.randomUUID(), parentSessionId: 'parent', anchorMessageUuid, pending: false }
  const rows: SessionMetadataMap = {
    parent: { name: 'Parent' },
    other: { name: 'Other' },
    child: { name: 'Child', sideChat, creationSetup },
    pending: { sideChat: { ...sideChat, pending: true } },
  }
  const fake = createFakeAgentActor('scout', {
    sessions: {
      notifySideChat: vi.fn(async () => {}),
      isKnown: async (id, options) => Boolean(rows[id]) && !(options?.excludeSideChats && rows[id].sideChat),
      threadBinding: async id => rows[id]?.sideChat,
      readMetadata: async () => rows,
      rename: async (id, name) => {
        rows[id].name = name
      },
    },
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
  const routes = new Hono<SessionActionEnv>()
  installSideChatRoutes(routes)
  for (const entry of threadActions) {
    const [method, suffix] = entry.split(' ')
    if (suffix !== 'answer-question') {
      routes.on(method, '/:id/sessions/:sessionId/' + suffix, c => c.text(c.get('threadParentId') ?? 'main'))
    }
  }
  routes.post('/:id/sessions/:sessionId/answer-question', AgentUser(), (c) =>
    c.json({ target: c.req.param('sessionId') }),
  )
  routes.get('/:id/sessions/:sessionId/answer-question', c => c.text('wrong method'))
  routes.post('/:id/sessions/:sessionId/unrelated/answer-question', c => c.text('wrong path'))
  app.route('/', routes)
  app.get('/:id/sessions/:sessionId/raw-log', (c) => c.text('unfiltered'))
  if (options.webBuild) {
    // The production server mounts static files and the SPA fallback after
    // the API (src/web/web-build.ts). Both match every request.
    app.use('/*', (_c, next) => next())
    app.get('*', c => c.text('index.html'))
  }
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
    anchorMessageUuid,
    requestId,
    setRole(value: typeof role) {
      role = value
    },
  }
}

it('uses the current role on every request and exposes only committed children', async () => {
  const { request, setRole } = fixture()
  setRole('viewer')
  expect((await request('parent/side-chats/child', 'PATCH')).status).toBe(403)
  expect((await request('child/answer-question', 'POST')).status).toBe(403)
  setRole(null)
  expect((await request('child/messages')).status).toBe(403)
})

it('refuses ordinary transcript access, nested roots, wrong parents and missing or pending children', async () => {
  const { request } = fixture()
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

it('keeps receipt writes and deletion off child routes', async () => {
  const { request } = fixture()
  expect((await request('parent/side-chats/child/read', 'POST', {})).status).toBe(404)
  expect((await request('parent/side-chats/child', 'DELETE')).status).toBe(404)
})

it('only shares exact action routes with committed children of an existing main session', async () => {
  const { request, rows } = fixture()
  const answer = (path: string) => request(path + '/answer-question', 'POST', {})
  expect(await (await answer('parent')).json()).toEqual({ target: 'parent' })
  expect(await (await answer('child')).json()).toEqual({ target: 'child' })
  expect((await answer('pending')).status).toBe(404)
  expect((await answer('other/side-chats/child')).status).toBe(404)
  expect((await answer('child/unrelated')).status).toBe(404)
  expect((await request('child/answer-question')).status).toBe(404)
  rows.parent = rows.pending
  expect((await answer('child')).status).toBe(404)
  delete rows.parent
  expect((await answer('child')).status).toBe(404)
})

describe.each([
  ['the API alone', false],
  ['catch-all routes mounted after the API', true],
])('with %s', (_name, webBuild) => {
  it.each([...threadActions].filter(action => !action.endsWith('answer-question')))('checks binding before %s', async action => {
    const { request, rows } = fixture({ webBuild })
    const [method, pattern] = action.split(' ')
    const suffix = pattern.replace(/:\w+/g, 'id')
    expect(await (await request('child/' + suffix, method)).text()).toBe('parent')
    expect((await request('pending/' + suffix, method)).status).toBe(404)
    delete rows.parent
    expect((await request('child/' + suffix, method)).status).toBe(404)
  })

  it('keeps unlisted and unknown child routes closed', async () => {
    const { request } = fixture({ webBuild })
    expect((await request('child/raw-log')).status).toBe(404)
    expect((await request('child/no-such-route')).status).toBe(404)
    expect((await request('child/answer-question')).status).toBe(404)
    expect(await (await request('parent/raw-log')).text()).toBe('unfiltered')
  })
})
