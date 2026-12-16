import { backgroundSettled } from '@shared/lib/background'
import { appendAttachedFiles } from '@shared/lib/utils/attached-files'
import { threadMentionSuffix } from '@shared/lib/utils/side-chat-reference'
import { tagSideChatSend } from './side-chat-context'
import { generateSessionName } from './session-name'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { AgentLocks } from '@shared/lib/agent-actor/agent-locks'
import { DeliveryError } from '@shared/lib/agent-actor/delivery-errors'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import type { SessionMetadataMap } from '@shared/lib/types/agent'
import { getSessionRosters } from './session-participants-service'
import { sideChatAnchors, listSideChats, startSideChat } from './side-chat-service'

vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
vi.mock('./session-participants-service', () => ({ getSessionRosters: vi.fn(async () => new Map()) }))
vi.mock('./session-name', () => ({ generateSessionName: vi.fn(async () => 'Invitation timing') }))

function fixture() {
  const metadata: SessionMetadataMap = { parent: { model: 'parent-model', starred: true } }
  const locks = new AgentLocks()
  const anchorMessageUuid = randomUUID()
  const boundary = randomUUID()
  const fake = createFakeAgentActor('scout', {
    container: { start: vi.fn(async () => {}) },
    sessions: {
      rename: vi.fn(async (id: string, name: string) => {
        metadata[id].name = name
      }),
      isKnown: async (id) => !!metadata[id],
      metadata: async (id) => metadata[id] ?? null,
      readMetadata: vi.fn<AgentOperations['sessions']['readMetadata']>(async (parent) =>
        Object.fromEntries(Object.entries(metadata).filter(([, m]) => m.sideChat?.parentSessionId === parent)),
      ),
      register: async (id, name, meta) => {
        metadata[id] = { ...meta, name }
      },
      updateMetadata: vi.fn<AgentOperations['sessions']['updateMetadata']>(async (id, patch) => (metadata[id] = { ...metadata[id], ...patch })),
      delete: vi.fn(async (id: string) => delete metadata[id]),
      deleteLive: async () => true,
      fork: vi.fn<AgentOperations['sessions']['fork']>(async (parent, bounded) => {
        const id = bounded?.targetId
        if (!id) throw new Error('Child must be registered before its transcript is written')
        expect(metadata[id]?.sideChat).toMatchObject({
          parentSessionId: parent,
          sourceBoundaryUuid: bounded?.upToMessageId ?? undefined,
          pending: true,
        })
        return { id }
      }),
      start: vi.fn<AgentOperations['sessions']['start']>(async (request) => {
        const id = randomUUID()
        metadata[id] = { ...request.metadata, name: request.name }
        return { id, createdAt: '', lastActivity: '', workingDirectory: '/workspace' }
      }),
    },
    messages: {
      findLastEntry: vi.fn<AgentOperations['messages']['findLastEntry']>(async () => null),
      sideChatContext: vi.fn<AgentOperations['messages']['sideChatContext']>(async () => ({
        anchorMessageUuid,
        anchor: 'Old answer',
        boundary,
        recent: 'Portable context',
        afterBoundary: 'Busy progress',
      })),
      deliver: vi.fn<AgentOperations['messages']['deliver']>(async () => ({ status: 'sent', queued: false })),
    },
    locks: { acquire: (key) => locks.acquire(key), release: async (key, token) => locks.release(key, token) },
  })
  const actor = createFakeRegistry([fake]).get('scout')
  Object.assign(actor, { live: vi.fn(async () => ({ activeSessionIds: ['b'], awaitingSessionIds: ['a'] })) })
  const input = {
    agentName: 'Scout',
    question: 'Why?',
    parentSessionId: 'parent',
    anchorMessageUuid,
    requestId: randomUUID(),
    userId: 'alice',
    launch: {
      name: 'Follow up',
      create: { initialMessage: 'Why?', model: 'parent-model' },
      metadata: { createdByUserId: 'alice' },
    },
  }
  return { actor, input, metadata, boundary, fake }
}

it('deduplicates concurrent retries while distinct requests create independent siblings', async () => {
  const { actor, input, metadata, boundary } = fixture()
  const fork = vi.mocked(actor.sessions.fork)
  const deliver = vi.mocked(actor.messages.deliver)
  const [a, retry, b] = await Promise.all([
    startSideChat(actor, input),
    startSideChat(actor, input),
    startSideChat(actor, { ...input, requestId: randomUUID() }),
  ])
  expect(a.id).toBe(retry.id)
  expect(a.id).not.toBe(b.id)
  expect(fork).toHaveBeenCalledTimes(2)
  expect(fork).toHaveBeenCalledWith('parent', expect.objectContaining({ upToMessageId: boundary, targetId: expect.any(String) }))
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: a.id,
      uuid: a.initialMessageUuid,
      content: expect.stringContaining('Busy progress'),
    }),
  )
  expect(metadata.parent).toEqual({ model: 'parent-model', starred: true })
  expect(metadata[a.id].starred).toBeUndefined()
  const { chats: list } = await listSideChats(actor, 'parent', 'alice')
  expect(list.map((item) => item.id).sort()).toEqual([a.id, b.id].sort())
  expect(list[0]).not.toHaveProperty('creationSetup')
  await expect(startSideChat(actor, { ...input, parentSessionId: a.id })).rejects.toThrow(/nested/i)
})

it('refuses to run a turn when an older image cannot honor the reserved ID', async () => {
  const { actor, input, metadata } = fixture()
  vi.mocked(actor.sessions.fork).mockResolvedValue(null)
  await expect(startSideChat(actor, input)).rejects.toThrow(/restart/i)
  expect(actor.sessions.start).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
  expect(Object.keys(metadata)).toEqual(['parent'])
})

it.each(['Why?', appendAttachedFiles('', ['uploads/report.pdf'])])('keeps one durable receipt for a lost first send without a safe boundary, case %#', async (message) => {
  const { actor, input, metadata } = fixture()
  Object.assign(input.launch.create, { initialMessage: message, maxTurns: 3, maxOutputTokens: 200 })
  vi.mocked(actor.messages.sideChatContext).mockResolvedValue({
    anchorMessageUuid: input.anchorMessageUuid, anchor: 'Old answer', recent: 'Portable context', afterBoundary: '',
  })
  const deliver = vi.mocked(actor.messages.deliver).mockImplementationOnce(async ({ sessionId, uuid }) => {
    expect(metadata[sessionId].sideChat).toMatchObject({ pending: true, parentSessionId: 'parent' })
    expect(metadata[sessionId].creationSetup).toMatchObject({ initialMessageUuid: uuid, requestId: input.requestId })
    throw new DeliveryError('unknown', 'lost response')
  })
  await expect(startSideChat(actor, input)).rejects.toThrow('lost response')
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  const [{ sessionId, uuid, content }] = deliver.mock.calls[0]
  expect(actor.sessions.fork).toHaveBeenCalledWith('parent', {
    targetId: sessionId, upToMessageId: null, defaults: expect.objectContaining({ maxTurns: 3, maxOutputTokens: 200 }),
  })
  expect(content).toContain('Portable context')
  expect(actor.sessions.start).not.toHaveBeenCalled()
  expect(metadata[sessionId].sideChat?.sourceBoundaryUuid).toBeUndefined()
  vi.mocked(actor.messages.findLastEntry).mockResolvedValueOnce({
    type: 'user', sessionId, uuid: uuid!, parentUuid: null, timestamp: new Date().toISOString(), message: { content },
  })
  const { parentSessionId, userId, anchorMessageUuid, requestId, agentName } = input
  const result = await startSideChat(actor, { parentSessionId, userId, anchorMessageUuid, requestId, agentName, reconcileOnly: true })
  expect(result).toMatchObject({ id: sessionId, recovered: true, initialMessageUuid: uuid })
  expect(metadata[sessionId].sideChat?.pending).toBe(false)
  expect(deliver).toHaveBeenCalledTimes(1)
})

it('treats a failed receipt write after delivery as unknown and never replays the send', async () => {
  const { actor, input } = fixture()
  vi.mocked(actor.messages.deliver).mockImplementationOnce(async () => {
    vi.mocked(actor.sessions.updateMetadata).mockRejectedValueOnce(new Error('index unavailable'))
    return { status: 'sent', queued: false }
  })
  await expect(startSideChat(actor, input)).rejects.toMatchObject({ accepted: 'unknown' })
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  expect(actor.messages.deliver).toHaveBeenCalledOnce()
})

it('allows retry after an attach failure before any message left the host', async () => {
  const { actor, input, metadata } = fixture()
  vi.mocked(actor.messages.deliver).mockRejectedValueOnce(new DeliveryError('unavailable', 'attach failed'))
  await expect(startSideChat(actor, input)).rejects.toThrow('attach failed')
  expect(Object.keys(metadata)).toEqual(['parent'])
  await startSideChat(actor, input)
  expect(actor.messages.deliver).toHaveBeenCalledTimes(2)
})

it('does not create a child when the source is unavailable', async () => {
  const { actor, input } = fixture()
  vi.mocked(actor.messages.sideChatContext).mockResolvedValue(null)
  const start = vi.mocked(actor.container.start)
  await expect(startSideChat(actor, input)).rejects.toThrow(/answer/i)
  expect(start).not.toHaveBeenCalled()
})

it('removes rejected forks and never automatically resends an ambiguous first turn', async () => {
  const { actor, input } = fixture()
  const deliver = vi
    .mocked(actor.messages.deliver)
    .mockRejectedValueOnce(new DeliveryError('rejected', 'rejected'))
    .mockRejectedValueOnce(new DeliveryError('unknown', 'ambiguous'))
  await expect(startSideChat(actor, input)).rejects.toThrow('rejected')
  await expect(startSideChat(actor, input)).rejects.toThrow('ambiguous')
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  expect(deliver).toHaveBeenCalledTimes(2)
  expect((await listSideChats(actor, 'parent', 'alice')).chats).toEqual([])
})

it('names an accepted child once from its question, never from inherited history or attribution', async () => {
  const { actor, input, metadata } = fixture()
  vi.mocked(generateSessionName).mockClear().mockResolvedValueOnce('**Invitation timing**')
  input.question = appendAttachedFiles('Why?', ['/workspace/uploads/report.txt'])
  input.launch.create.initialMessage = 'Private attribution: ' + input.question
  const result = await startSideChat(actor, input)
  await startSideChat(actor, input)
  await backgroundSettled()
  expect(generateSessionName).toHaveBeenCalledExactlyOnceWith('Why?', 'Scout')
  expect(metadata[result.id].name).toBe('Invitation timing')
})

it('discards a late title suggestion after a manual rename', async () => {
  const { actor, input, metadata } = fixture()
  const suggestion = Promise.withResolvers<string>()
  vi.mocked(generateSessionName).mockReturnValueOnce(suggestion.promise)
  const result = await startSideChat(actor, input)
  await actor.sessions.rename(result.id, 'Mine')
  suggestion.resolve('Other title')
  await backgroundSettled()
  expect(metadata[result.id].name).toBe('Mine')
})

it('rejects malformed receipt and anchor IDs before reading or forking a parent', async () => {
  const { actor, input } = fixture()
  await expect(startSideChat(actor, { ...input, requestId: 'bad' })).rejects.toThrow()
  await expect(startSideChat(actor, { ...input, anchorMessageUuid: 'bad' })).rejects.toThrow()
  expect(actor.messages.sideChatContext).not.toHaveBeenCalled()
})

it('cleans up a failed copy before retrying and never delivers to an unexpected id', async () => {
  const { actor, metadata, input } = fixture()
  vi.mocked(actor.sessions.fork).mockResolvedValueOnce({ id: 'unrelated' })
  await expect(startSideChat(actor, input)).rejects.toThrow(/unexpected/i)
  expect(actor.messages.deliver).not.toHaveBeenCalled()
  expect(actor.sessions.delete).not.toHaveBeenCalledWith('unrelated')
  expect(Object.keys(metadata)).toEqual(['parent'])
  await startSideChat(actor, input)
  expect(actor.messages.deliver).toHaveBeenCalledTimes(1)
})

it('does not restart creation after the original parent disappears', async () => {
  const { actor, metadata, input } = fixture()
  vi.mocked(actor.sessions.fork).mockImplementationOnce(async () => {
    delete metadata.parent
    return null
  })
  await expect(startSideChat(actor, input)).rejects.toThrow(/restart/i)
  await expect(startSideChat(actor, input)).rejects.toThrow('Parent session unavailable')
  expect(actor.sessions.start).not.toHaveBeenCalled()
})

it('recovers a lost acknowledgement from the first persisted child message without another delivery', async () => {
  const { actor, input, metadata } = fixture()
  const deliver = vi.mocked(actor.messages.deliver).mockRejectedValueOnce(new DeliveryError('unknown', 'ambiguous'))
  await expect(startSideChat(actor, input)).rejects.toThrow('ambiguous')
  const [{ sessionId, uuid, content }] = deliver.mock.calls[0]
  if (!uuid) throw Error('Missing first-turn UUID')
  const first = {
    type: 'user' as const,
    sessionId,
    uuid,
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: { content },
  }
  const lookup = vi
    .mocked(actor.messages.findLastEntry)
    .mockResolvedValueOnce({ ...first, forkedFrom: { sessionId: 'parent', messageUuid: input.anchorMessageUuid } })
    .mockResolvedValueOnce(first)
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  const recovered = await startSideChat(actor, input)
  expect(recovered).toMatchObject({ id: sessionId, initialMessageUuid: uuid, replayed: true, recovered: true })
  expect(lookup).toHaveBeenCalledWith(sessionId, { kind: 'user', uuid, includeMerged: true })
  expect(metadata[sessionId].sideChat?.pending).toBe(false)
  await startSideChat(actor, input)
  expect(lookup).toHaveBeenCalledTimes(2)
  expect(deliver).toHaveBeenCalledTimes(1)
  expect((await listSideChats(actor, 'parent', 'alice')).chats).toHaveLength(1)
})

it('recovers an opening merged under the second request’s UUID without sending either request again', async () => {
  const { actor, input } = fixture()
  const discussionId = randomUUID()
  const suffix = async (messageUuid: string) =>
    threadMentionSuffix({ messageUuid, discussionId, replyId: input.requestId, excerpt: '' })
  const request = { ...input, discussionId, suffix }
  const deliver = vi.mocked(actor.messages.deliver).mockRejectedValueOnce(new DeliveryError('unknown', 'ambiguous'))
  await expect(startSideChat(actor, request)).rejects.toThrow('ambiguous')
  const [{ sessionId, uuid, content }] = deliver.mock.calls[0]
  if (!uuid) throw Error('Missing first-turn UUID')
  const second = randomUUID()
  const next = 'More' + threadMentionSuffix({ messageUuid: second, discussionId, replyId: randomUUID(), excerpt: '' })
  const lookup = vi.mocked(actor.messages.findLastEntry).mockResolvedValueOnce({
    type: 'user', sessionId, uuid: second, mergedSendUuids: [uuid],
    parentUuid: null, timestamp: new Date().toISOString(),
    message: { content: [{ type: 'text', text: content + '\n' }, { type: 'text', text: tagSideChatSend(second, next) }] },
  })
  const recovered = await startSideChat(actor, request)
  expect(lookup).toHaveBeenCalledWith(sessionId, { kind: 'user', uuid, includeMerged: true })
  expect(recovered).toMatchObject({ id: sessionId, initialMessageUuid: uuid, recovered: true })
  expect(deliver).toHaveBeenCalledTimes(1)
})

it('loads compact references without a roster or live read and targets a single opened child', async () => {
  const { actor, metadata, input } = fixture()
  const sideChat = { anchorMessageUuid: input.anchorMessageUuid, parentSessionId: 'parent', pending: false }
  for (let i = 0; i < 1000; i++) metadata['child-' + i] = { sideChat, name: 'Hidden in count projection' }
  metadata.pending = { sideChat: { ...sideChat, pending: true } }
  const rosters = vi.mocked(getSessionRosters).mockClear()
  metadata['child-1'].sideChatActivity = { lastMessageUuid: randomUUID(), replyCount: 4, lastActivity: new Date().toISOString(), preview: 'Later' }
  metadata['child-1'].sideChatReadCounts = { alice: 1 }
  const anchors = await sideChatAnchors(actor, 'parent', 'alice')
  expect(anchors[1]).toMatchObject({ unreadCount: 3, replyCount: 4 })
  expect(anchors).toHaveLength(1000)
  expect(anchors[0]).toEqual({ id: 'child-0', anchorMessageUuid: input.anchorMessageUuid })
  expect(rosters).not.toHaveBeenCalled()
  expect(actor.live).not.toHaveBeenCalled()
  const selected = await listSideChats(actor, 'parent', 'alice', { childId: 'child-987' })
  expect(selected.chats.map(row => row.id)).toEqual(['child-987'])
  expect(actor.sessions.readMetadata).toHaveBeenCalledTimes(1)
})

it('serves one filtered, stable page with a single live snapshot and roster query, without reading transcripts', async () => {
  const { actor, metadata, input } = fixture()
  const anchorMessageUuid = input.anchorMessageUuid
  const sideChat = { anchorMessageUuid, parentSessionId: 'parent', pending: false }
  const activity = {
    replyCount: 3,
    preview: 'Preview',
    lastActivity: '2026-12-01T00:00:00Z',
    lastMessageUuid: randomUUID(),
  }
  for (const id of ['c', 'b', 'a']) {
    metadata[id] = {
      name: 'Name ' + id,
      sideChat,
      sideChatActivity: activity,
      sideChatReadCounts: { alice: 2, bob: 3 },
    }
  }
  metadata.pending = { sideChat: { ...sideChat, pending: true } }
  metadata.other = { name: 'Another', sideChat: { ...sideChat, anchorMessageUuid: randomUUID() } }
  const rosters = vi.mocked(getSessionRosters).mockClear()
  const index = vi.mocked(actor.sessions.readMetadata)
  const first = await listSideChats(actor, 'parent', 'alice', { anchorMessageUuid, limit: 2 })
  expect(first).toMatchObject({
    chats: [
      { id: 'a', isAwaitingInput: true, unreadCount: 1, replyCount: 3, preview: 'Preview' },
      { id: 'b', isActive: true, unreadCount: 1 },
    ],
    nextCursor: 'b',
  })
  expect(first.chats[0]).not.toHaveProperty('sideChatReadCounts')
  expect(index).toHaveBeenCalledExactlyOnceWith('parent')
  expect(actor.live).toHaveBeenCalledTimes(1)
  expect(rosters).toHaveBeenCalledExactlyOnceWith('scout', ['a', 'b'])
  expect(actor.messages.sideChatTurns).not.toHaveBeenCalled()
  expect(actor.sessions.live).not.toHaveBeenCalled()
  const second = await listSideChats(actor, 'parent', 'bob', { anchorMessageUuid, cursor: first.nextCursor! })
  expect(second).toMatchObject({ chats: [{ id: 'c', unreadCount: 0 }], nextCursor: null })
  expect((await listSideChats(actor, 'parent', 'bob', { search: 'NAME C' })).chats.map((c) => c.id)).toEqual(['c'])
  expect((await listSideChats(actor, 'parent', 'bob', { search: 'preview' })).chats).toHaveLength(3)
  expect((await listSideChats(actor, 'parent', 'bob', { cursor: 'missing' })).chats).toEqual([])
})

it('counts the first accepted turn immediately without exposing the handoff or notifying its sender', async () => {
  const { actor, input } = fixture()
  const created = await startSideChat(actor, input)
  const alice = await listSideChats(actor, 'parent', 'alice')
  expect(alice.chats).toMatchObject([
    { id: created.id, preview: 'Why?', replyCount: 1, unreadCount: 0, lastMessageUuid: created.initialMessageUuid },
  ])
  expect((await listSideChats(actor, 'parent', 'bob')).chats[0].unreadCount).toBe(1)
})

it('reclaims only a pre-delivery reservation after a host restart', async () => {
  const { actor, input, metadata } = fixture()
  metadata.interrupted = {
    creationSetup: { userId: input.userId, requestId: input.requestId, initialMessageUuid: randomUUID() },
    sideChat: {
      parentSessionId: input.parentSessionId,
      anchorMessageUuid: input.anchorMessageUuid,
      pending: true,
      preparing: true,
    },
  }
  const fresh = await startSideChat(actor, input)
  expect(metadata.interrupted).toBeUndefined()
  expect(fresh.replayed).toBe(false)
  expect(actor.messages.deliver).toHaveBeenCalledTimes(1)
})

it('links a child to its discussion and scopes the lookback marker to the accepted send UUID', async () => {
  const { actor, input, metadata } = fixture()
  const discussionId = randomUUID()
  const suffix = vi.fn(async (uuid: string) => 'read ' + uuid)
  const first = await startSideChat(actor, { ...input, discussionId, suffix })
  await startSideChat(actor, { ...input, discussionId, suffix })
  expect(metadata[first.id].sideChat?.discussionId).toBe(discussionId)
  expect(suffix).toHaveBeenCalledExactlyOnceWith(first.initialMessageUuid)
  expect(actor.messages.deliver).toHaveBeenCalledWith(expect.objectContaining({
    content: expect.stringContaining('read ' + first.initialMessageUuid),
  }))
  await expect(startSideChat(actor, { ...input, discussionId: randomUUID(), suffix })).rejects.toThrow()
  expect(actor.messages.deliver).toHaveBeenCalledTimes(1)
})

it('refuses a second first turn if the first discussion receipt is still unbound', async () => {
  const { actor, input } = fixture()
  const discussionId = randomUUID()
  vi.mocked(actor.messages.deliver).mockRejectedValueOnce(new DeliveryError('unknown', 'ambiguous'))
  await expect(startSideChat(actor, { ...input, discussionId })).rejects.toThrow('ambiguous')
  await expect(startSideChat(actor, {
    ...input, discussionId, userId: 'bob', requestId: randomUUID(),
  })).rejects.toThrow(/already reserved/i)
  expect(actor.messages.deliver).toHaveBeenCalledTimes(1)
  expect(actor.sessions.fork).toHaveBeenCalledTimes(1)
})
