import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'
import { createFakeAgentActor } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import { readSideChatTurns, sideChatPrompt } from '@shared/lib/services/side-chat-context'
import { threadMentionSuffix } from '@shared/lib/utils/side-chat-reference'
import { threadInvocation } from './thread-invocation'

const actor = createFakeAgentActor('scout', {
  locks: { acquire: async () => 'token', release: async () => {} },
  sessions: { notifySideChat: async () => {} },
})
const key = { agentSlug: actor.slug, sessionId: 'parent', discussionId: randomUUID() }
const anchorMessageUuid = randomUUID()
const replyId = randomUUID()
const childId = randomUUID()
const deliveryUuid = randomUUID()
const pending = { userId: 'local', invokeAgent: true, invocationStatus: 'pending' }
const { getThread, getThreadReply, bindThreadChild, failInterruptedJoin } = vi.hoisted(() => ({
  getThread: vi.fn(),
  getThreadReply: vi.fn(),
  bindThreadChild: vi.fn(async () => true),
  failInterruptedJoin: vi.fn(async () => {}),
}))

vi.mock('../middleware/auth', () => ({ getResolvedAgent: () => actor }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => false }))
vi.mock('@shared/lib/session-threads/thread-service', () => ({
  getThread,
  getThreadReply,
  bindThreadChild,
  failInterruptedJoin,
}))

const handlers = { prepare: vi.fn(), attribute: vi.fn() }
const invoke = threadInvocation(handlers)
const app = new Hono().post('/', async (c) => c.text(String(await invoke(c, key, replyId, 'check'))))
const check = async () => (await app.request('/', { method: 'POST' })).text()

it('links an already accepted first turn after the host lost its response without starting another session', async () => {
  getThreadReply.mockResolvedValue({ ...pending, deliveryUuid: null })
  const sideChat = {
    parentSessionId: key.sessionId,
    anchorMessageUuid,
    discussionId: key.discussionId,
    pending: false,
  }
  const creationSetup = { initialMessageUuid: randomUUID(), requestId: replyId, userId: 'local' }
  const child = { sideChat, creationSetup }
  getThread.mockResolvedValue({ anchorMessageUuid, childId: null, runtime: {} })
  actor.sessions.isKnown.mockResolvedValue(true)
  actor.sessions.metadata.mockImplementation(async (id) => (id === childId ? child : {}))
  actor.sessions.readMetadata.mockResolvedValue({ [childId]: child })
  expect(await check()).toBe('delivered')
  expect(bindThreadChild).toHaveBeenCalledWith(key, childId)
  expect(handlers.prepare).not.toHaveBeenCalled()
  expect(actor.sessions.fork).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
})

it('uses only the matching stamped follow-up as proof and never retries an ambiguous delivery', async () => {
  getThread.mockResolvedValue({ anchorMessageUuid, childId, runtime: {} })
  getThreadReply.mockResolvedValue({ ...pending, deliveryUuid })
  const turn = { type: 'user' as const, uuid: deliveryUuid, text: '@Scout check', timestamp: new Date().toISOString() }
  actor.messages.sideChatTurns
    .mockResolvedValueOnce([{ ...turn, threadReplyId: randomUUID() }])
    .mockResolvedValueOnce([{ ...turn, threadReplyId: replyId }])
  expect(await check()).toBe('uncertain')
  getThreadReply.mockResolvedValue({ ...pending, deliveryUuid, invocationStatus: 'uncertain' })
  expect(await check()).toBe('delivered')
  expect(actor.messages.sideChatTurns).toHaveBeenCalledWith(childId, key.sessionId, undefined, deliveryUuid)
  expect(handlers.attribute).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
})

it('proves a follow-up after 51 later turns using its host UUID, without re-delivering', async () => {
  getThread.mockResolvedValue({ anchorMessageUuid, childId, runtime: {} })
  getThreadReply.mockResolvedValue({ ...pending, deliveryUuid })
  const entry = (type: 'user' | 'assistant', content: string, uuid: string = randomUUID()) => ({
    type, uuid, message: { content }, timestamp: new Date().toISOString(), parentUuid: null, sessionId: childId,
  })
  const context = { anchorMessageUuid, anchor: 'Question', afterBoundary: '', recent: '' }
  const first = entry('user', sideChatPrompt(context, key.sessionId, '@Scout join', false))
  const stamped = entry('user', 'Follow-up' + threadMentionSuffix({
    messageUuid: deliveryUuid, replyId, discussionId: key.discussionId, excerpt: '',
  }), deliveryUuid)
  const rows = [...Array.from({ length: 51 }, () => entry('assistant', 'later')), stamped, first]
  expect((await readSideChatTurns(rows, first.uuid)).some(turn => turn.threadReplyId === replyId)).toBe(false)
  actor.messages.sideChatTurns.mockImplementationOnce(async (_id, _parent, before, through) =>
    readSideChatTurns(rows, first.uuid, before, through))
  expect(await check()).toBe('delivered')
  expect(actor.messages.deliver).not.toHaveBeenCalled()
})

it('does not replay an initial request when no acceptance receipt survives', async () => {
  getThread.mockResolvedValue({ anchorMessageUuid, childId: null, runtime: {} })
  getThreadReply.mockResolvedValue({ ...pending, deliveryUuid: null })
  actor.sessions.isKnown.mockResolvedValue(true)
  actor.sessions.metadata.mockResolvedValue({})
  actor.sessions.readMetadata.mockResolvedValue({})
  expect(await check()).toBe('uncertain')
  expect(actor.sessions.fork).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
})

it('records an interrupted copy as retryable before deleting the only proof that dispatch never started', async () => {
  const child = {
    creationSetup: { initialMessageUuid: randomUUID(), requestId: replyId, userId: 'local' },
    sideChat: { parentSessionId: key.sessionId, anchorMessageUuid, discussionId: key.discussionId, pending: true, preparing: true },
  }
  getThread.mockResolvedValue({ anchorMessageUuid, childId: null, runtime: {} })
  getThreadReply.mockResolvedValue({ ...pending, deliveryUuid: null })
  actor.sessions.isKnown.mockResolvedValue(true)
  actor.sessions.metadata.mockImplementation(async id => id === childId ? child : {})
  actor.sessions.readMetadata.mockResolvedValue({ [childId]: child })
  actor.sessions.delete.mockResolvedValue(true)
  failInterruptedJoin.mockRejectedValueOnce(new Error('receipt write unavailable'))
  expect(await check()).toBe('uncertain')
  expect(actor.sessions.delete).not.toHaveBeenCalled()

  getThreadReply.mockResolvedValue({ ...pending, invocationStatus: 'uncertain', deliveryUuid: null })
  expect(await check()).toBe('failed')
  expect(failInterruptedJoin).toHaveBeenCalledWith(key, replyId)
  expect(actor.sessions.delete).toHaveBeenCalledWith(childId)
  getThreadReply.mockResolvedValue({ ...pending, invocationStatus: 'failed', deliveryUuid: null })
  actor.sessions.readMetadata.mockResolvedValue({})
  expect(await check()).toBe('failed')
  expect(actor.sessions.fork).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
})
