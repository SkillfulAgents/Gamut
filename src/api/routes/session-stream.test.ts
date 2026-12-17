import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { createFakeAgentActor } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import { globalFeed, userFeedChannel, type GlobalFeedListener } from '@shared/lib/notifications/global-feed'
import { userHasMinRoleOnAgent } from '@shared/lib/services/agent-acl-role'
import { attachLiveSessionsHarness, createStreamClient } from '@shared/lib/agent-actor/testing/live-sessions-harness'
import { refreshSideChatActivity } from '@shared/lib/agent-actor/side-chat-activity'
import { isAuthMode } from '@shared/lib/auth/mode'
import { ACCESS_RECHECK_MS } from '../lib/agent-access-gate'
import { installSessionStream } from './session-stream'
import { installSideChatRoutes } from './session-side-chats'

vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: vi.fn(() => true) }))
vi.mock('@shared/lib/services/agent-acl-role', () => ({ userHasMinRoleOnAgent: vi.fn(async () => true) }))
vi.mock('@shared/lib/agent-actor/side-chat-activity', () => ({ refreshSideChatActivity: vi.fn(async () => {}) }))

const live = attachLiveSessionsHarness()
const sideChat = { discussionId: crypto.randomUUID(), parentSessionId: 'parent', anchorMessageUuid: 'answer', pending: false }

afterEach(() => {
  vi.mocked(isAuthMode).mockReturnValue(true)
  live.reset()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function fixture() {
  let onEvent: GlobalFeedListener
  let closed: AbortSignal | undefined
  const subscribe = vi.spyOn(globalFeed, 'subscribe').mockImplementation(async (_, listener, options) => {
    onEvent = listener
    closed = options?.signal
    return { unsubscribe: vi.fn() }
  })
  const cancel = vi.fn()
  let output: ReadableStreamDefaultController<{ id: string; data: string }>
  const frames = new ReadableStream<{ id: string; data: string }>({
    start(controller) {
      output = controller
      controller.enqueue({ id: 'epoch:3', data: '{"type":"stream_delta","text":"hello"}' })
    },
    cancel,
  })
  const metadata = vi.fn(async (id: string) =>
    id === 'parent' || id === 'missing' ? null : { sideChat: { ...sideChat, pending: id === 'pending' } },
  )
  const actor = createFakeAgentActor('agent', { sessions: { threadBinding: async id => (await metadata(id))?.sideChat, isKnown: async id => id !== 'missing' } })
  actor.messages.follow.mockResolvedValue(frames)
  const app = new Hono<{ Variables: { user: { id: string }; agentRecord: unknown; agentId: string; resolvedAgentRole: unknown } }>()
  app.use('*', async (c, next) => {
    c.set('user', { id: 'reader' })
    c.set('agentRecord', actor)
    c.set('agentId', 'agent')
    c.set('resolvedAgentRole', { userId: 'reader', agentSlug: 'agent', role: 'viewer' })
    return next()
  })
  installSideChatRoutes(app)
  installSessionStream(app)
  return {
    open: (path = 'child') =>
      app.request('/agent/sessions/' + path + '/stream', { headers: { 'Last-Event-ID': 'epoch:2' } }),
    revoke: (agentSlug: string) => onEvent({ type: 'agent_access_revoked', agentSlug }),
    closed: () => closed?.aborted,
    send: (id: string) => output.enqueue({ id, data: '{"type":"stream_delta","text":"more"}' }),
    end: () => output.close(),
    subscribe,
    actor,
    cancel,
    metadata,
  }
}

it.each([
  'other/side-chats/child',
  'missing',
  'pending',
  'a%2Fb',
])('rejects %s before opening any stream', async (path) => {
  const test = fixture()
  expect((await test.open(path)).status).toBe(404)
  expect(test.actor.messages.follow).not.toHaveBeenCalled()
  expect(test.subscribe).not.toHaveBeenCalled()
})

it.each(['child', 'parent'])('replays only the requested %s and closes its stream on access revocation', async id => {
  const test = fixture()
  const response = await test.open(id)
  const reader = response.body!.getReader()
  const chunk = new TextDecoder().decode((await reader.read()).value)
  expect(chunk).toContain('id: epoch:3')
  expect(chunk).toContain('"text":"hello"')
  expect(test.subscribe.mock.calls[0][0]).toEqual([userFeedChannel('reader')])
  expect(test.actor.messages.follow).toHaveBeenCalledWith(id, { after: 'epoch:2' })
  test.revoke('other')
  expect(test.closed()).toBe(false)
  test.revoke('agent')
  expect((await reader.read()).done).toBe(true)
  expect(test.closed()).toBe(true)
  expect(test.cancel).toHaveBeenCalledOnce()
  expect(test.metadata).toHaveBeenCalledOnce()
})

it('checks the ACL after the listener attaches, closing the race with AgentRead', async () => {
  vi.mocked(userHasMinRoleOnAgent).mockResolvedValueOnce(false)
  const test = fixture()
  expect(await (await test.open()).text()).toBe('')
  expect(test.actor.messages.follow).not.toHaveBeenCalled()
  expect(test.closed()).toBe(true)
})

it('drops the membership subscription and child reader when the drawer disconnects', async () => {
  const test = fixture()
  const reader = (await test.open()).body!.getReader()
  await reader.read()
  await reader.cancel()
  expect(test.closed()).toBe(true)
  expect(test.cancel).toHaveBeenCalledOnce()
})

it.each(['session_idle', 'session_error'])(
  'refreshes activity before a content-free parent hint on %s',
  async (type) => {
    const sessions = live.sessions('agent')
    const parent = live.collect('agent', 'parent')
    const sibling = live.collect('agent', 'sibling')
    const child = live.collect('agent', 'child')
    await sessions.subscribe('child', createStreamClient(), 'child', { sideChat })
    for (let i = 0; i < 100; i++) sessions.emit('child', { type: 'stream_delta', text: 'private' })
    expect(child.events).toHaveLength(100)
    expect(parent.events).toHaveLength(0)
    expect(refreshSideChatActivity).not.toHaveBeenCalled()
    sessions.emit('child', { type, text: 'private' })
    expect(parent.events).toHaveLength(0)
    await vi.waitFor(() => expect(parent.events).toEqual([{ type: 'side_chats_updated', childId: 'child' }]))
    expect(refreshSideChatActivity).toHaveBeenCalledExactlyOnceWith(live.store('agent'), 'child')
    expect(sibling.events).toHaveLength(0)
  },
)

it('does not miss a replayed terminal event while a cold attachment loads its existing metadata', async () => {
  const sessionService = await import('@shared/lib/services/session-service')
  const lookup = Promise.withResolvers<{ sideChat: typeof sideChat }>()
  const metadata = vi.spyOn(sessionService, 'getSessionMetadata').mockReturnValueOnce(lookup.promise)
  const sessions = live.sessions('agent')
  const parent = live.collect('agent', 'parent')
  await sessions.subscribe('child', createStreamClient(), 'child')
  sessions.emit('child', { type: 'session_idle' })
  expect(parent.events).toEqual([])
  lookup.resolve({ sideChat })
  await vi.waitFor(() => expect(parent.events).toEqual([{ type: 'side_chats_updated', childId: 'child' }]))
  expect(metadata).toHaveBeenCalledOnce()
  expect(refreshSideChatActivity).toHaveBeenCalledOnce()
})

it('skips the provisional idle marker when a reattach finds no new turn', async () => {
  const sessions = live.sessions('agent')
  const parent = live.collect('agent', 'parent')
  await sessions.attachReplaying('child', createStreamClient(), { sideChat })
  expect(refreshSideChatActivity).not.toHaveBeenCalled()
  expect(parent.events).toEqual([])
})

it('recovers from a lost revocation hint on later traffic without querying on every frame', async () => {
  const test = fixture()
  const reader = (await test.open()).body!.getReader()
  await reader.read()
  for (let i = 4; i < 24; i++) {
    test.send('epoch:' + i)
    expect((await reader.read()).done).toBe(false)
  }
  expect(userHasMinRoleOnAgent).toHaveBeenCalledOnce()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ACCESS_RECHECK_MS + 1)
  vi.mocked(userHasMinRoleOnAgent).mockResolvedValueOnce(false)
  test.send('epoch:24')
  expect((await reader.read()).done).toBe(true)
  expect(test.closed()).toBe(true)
  expect(test.cancel).toHaveBeenCalledOnce()
})

it('uses no membership feed or ACL query in local mode and handles a deleted child', async () => {
  vi.mocked(isAuthMode).mockReturnValue(false)
  const test = fixture()
  const reader = (await test.open()).body!.getReader()
  expect((await reader.read()).done).toBe(false)
  test.end()
  expect((await reader.read()).done).toBe(true)
  expect(test.subscribe).not.toHaveBeenCalled()
  expect(userHasMinRoleOnAgent).not.toHaveBeenCalled()
})

it('retries a failed policy lookup on turn end without querying on each delta', async () => {
  const sessionService = await import('@shared/lib/services/session-service')
  const metadata = vi.spyOn(sessionService, 'getSessionMetadata')
    .mockRejectedValueOnce(new Error('Temporary index failure'))
    .mockResolvedValueOnce({ sideChat })
  const sessions = live.sessions('agent')
  const parent = live.collect('agent', 'parent')
  await sessions.subscribe('child', createStreamClient(), 'child')
  for (let i = 0; i < 10; i++) sessions.emit('child', { type: 'stream_delta', text: 'private' })
  expect(metadata).toHaveBeenCalledOnce()
  sessions.emit('child', { type: 'session_idle' })
  await vi.waitFor(() => expect(parent.events).toEqual([{ type: 'side_chats_updated', childId: 'child' }]))
  expect(metadata).toHaveBeenCalledTimes(2)
  expect(refreshSideChatActivity).toHaveBeenCalledOnce()
})
