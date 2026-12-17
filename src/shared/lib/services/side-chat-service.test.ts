import { backgroundSettled } from '@shared/lib/background'
import { appendAttachedFiles } from '@shared/lib/utils/attached-files'
import { threadMentionSuffix } from '@shared/lib/utils/side-chat-reference'
import { tagSessionSend } from './session-send-identity'
import { generateSessionName } from './session-name'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { AgentLocks } from '@shared/lib/agent-actor/agent-locks'
import { DeliveryError } from '@shared/lib/agent-actor/delivery-errors'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import type { SessionMetadataMap } from '@shared/lib/types/agent'
import { markThreadReserved } from '@shared/lib/session-threads/thread-service'
import { startSideChat } from './side-chat-service'

vi.mock('@shared/lib/session-threads/thread-service', () => ({
  markThreadReserved: vi.fn(async () => {}),
  failUnreservedJoin: vi.fn(async () => false),
}))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
const { writeAuthor, removeAuthor } = vi.hoisted(() => ({ writeAuthor: vi.fn(), removeAuthor: vi.fn() }))
vi.mock('@shared/lib/db', () => ({ db: { insert: () => ({ values: writeAuthor }) } }))
vi.mock('./message-author', () => ({ deleteMessageAuthorBestEffort: removeAuthor }))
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
      isKnown: async (id, opts) => !!metadata[id] && !(opts?.excludeSideChats && metadata[id].sideChat),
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
    mode: 'dispatch' as const,
    agentName: 'Scout',
    question: 'Why?',
    parentSessionId: 'parent',
    anchorMessageUuid,
    discussionId: randomUUID(),
    requestId: randomUUID(),
    userId: 'alice',
    launch: {
      name: 'Follow up',
      context: { channel: 'ui' as const, sender: { type: 'human' as const, id: 'alice' } },
      create: { initialMessage: 'Why?', model: 'parent-model' },
      metadata: { createdByUserId: 'alice' },
    },
  }
  const suffix = async (messageUuid: string) =>
    threadMentionSuffix({ messageUuid, discussionId: input.discussionId, replyId: input.requestId, excerpt: '' })
  return { actor, input: { ...input, suffix }, metadata, boundary, fake }
}

it('never forks or dispatches if SQL no longer grants the opening claim', async () => {
  const { actor, input, metadata } = fixture()
  vi.mocked(markThreadReserved).mockRejectedValueOnce(new Error('lost claim'))
  await expect(startSideChat(actor, input)).rejects.toThrow('lost claim')
  expect(actor.sessions.fork).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
  expect(Object.keys(metadata)).toEqual(['parent'])
})

it('deduplicates concurrent retries while distinct requests create independent siblings', async () => {
  const { actor, input, metadata, boundary } = fixture()
  const fork = vi.mocked(actor.sessions.fork)
  const deliver = vi.mocked(actor.messages.deliver)
  const [a, retry, b] = await Promise.all([
    startSideChat(actor, input),
    startSideChat(actor, input),
    startSideChat(actor, { ...input, requestId: randomUUID(), discussionId: randomUUID() }),
  ])
  expect(a.id).toBe(retry.id)
  expect(a.id).not.toBe(b.id)
  expect(fork).toHaveBeenCalledTimes(2)
  expect(fork).toHaveBeenCalledWith('parent', expect.objectContaining({ upToMessageId: boundary, targetId: expect.any(String) }))
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      context: input.launch.context,
      sessionId: a.id,
      uuid: a.initialMessageUuid,
      content: expect.stringContaining('Busy progress'),
    }),
  )
  expect(metadata.parent).toEqual({ model: 'parent-model', starred: true })
  expect(metadata[a.id].starred).toBeUndefined()
  expect(metadata[a.id].sideChat?.pending).toBe(false)
  expect(metadata[b.id].sideChat?.pending).toBe(false)
  await expect(startSideChat(actor, { ...input, parentSessionId: a.id })).rejects.toThrow('Parent session unavailable')
})

it('never dispatches a delivery check, even when the caller retained the launch options', async () => {
  const { actor, input } = fixture()
  await expect(startSideChat(actor, { ...input, mode: 'check' })).rejects.toMatchObject({ accepted: 'unknown' })
  expect(actor.container.start).not.toHaveBeenCalled()
  expect(actor.sessions.fork).not.toHaveBeenCalled()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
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
  vi.mocked(actor.messages.findLastEntry).mockResolvedValueOnce({
    type: 'user', sessionId, uuid: uuid!, parentUuid: null, timestamp: new Date().toISOString(), message: { content },
  })
  const { parentSessionId, userId, anchorMessageUuid, discussionId, requestId, agentName } = input
  const result = await startSideChat(actor, { parentSessionId, userId, anchorMessageUuid, discussionId, requestId, agentName, mode: 'check' })
  expect(result).toMatchObject({ id: sessionId, initialMessageUuid: uuid })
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
  const { actor, input, metadata } = fixture()
  const deliver = vi
    .mocked(actor.messages.deliver)
    .mockRejectedValueOnce(new DeliveryError('rejected', 'rejected'))
    .mockRejectedValueOnce(new DeliveryError('unknown', 'ambiguous'))
  await expect(startSideChat(actor, input)).rejects.toThrow('rejected')
  await expect(startSideChat(actor, input)).rejects.toThrow('ambiguous')
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(Object.values(metadata).some(row => row.sideChat && !row.sideChat.pending)).toBe(false)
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
    .mockClear()
    .mockResolvedValueOnce({ ...first, forkedFrom: { sessionId: 'parent', messageUuid: input.anchorMessageUuid } })
    .mockResolvedValueOnce({ ...first, message: { content: content.replace(input.requestId, randomUUID()) } })
    .mockResolvedValueOnce(first)
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  // A matching send UUID with another reply's marker isn't proof.
  await expect(startSideChat(actor, input)).rejects.toThrow(/pending/i)
  const recovered = await startSideChat(actor, input)
  expect(recovered).toMatchObject({ id: sessionId, initialMessageUuid: uuid })
  expect(lookup).toHaveBeenCalledWith(sessionId, { kind: 'user', uuid, includeMerged: true })
  expect(metadata[sessionId].sideChat?.pending).toBe(false)
  await startSideChat(actor, input)
  expect(lookup).toHaveBeenCalledTimes(3)
  expect(deliver).toHaveBeenCalledTimes(1)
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
    message: { content: [{ type: 'text', text: content + '\n' }, { type: 'text', text: tagSessionSend(second, next) }] },
  })
  const recovered = await startSideChat(actor, request)
  expect(lookup).toHaveBeenCalledWith(sessionId, { kind: 'user', uuid, includeMerged: true })
  expect(recovered).toMatchObject({ id: sessionId, initialMessageUuid: uuid })
  expect(deliver).toHaveBeenCalledTimes(1)
})

it('counts only agent responses in the child of a shared thread', async () => {
  const { actor, input, metadata } = fixture()
  const created = await startSideChat(actor, { ...input, discussionId: randomUUID() })
  expect(metadata[created.id].sideChatActivity).toMatchObject({
    replyCount: 0, lastMessageUuid: created.initialMessageUuid,
  })
})

it('reclaims only a pre-delivery reservation after a host restart', async () => {
  const { actor, input, metadata } = fixture()
  metadata.interrupted = {
    creationSetup: { userId: input.userId, requestId: input.requestId, initialMessageUuid: randomUUID() },
    sideChat: {
      parentSessionId: input.parentSessionId,
      anchorMessageUuid: input.anchorMessageUuid,
      discussionId: input.discussionId,
      pending: true,
      preparing: true,
    },
  }
  const fresh = await startSideChat(actor, input)
  expect(metadata.interrupted).toBeUndefined()
  expect(fresh.id).not.toBe('interrupted')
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

it('records the opening author before a fast turn can finish, retaining it after a lost response', async () => {
  const { actor, input } = fixture()
  writeAuthor.mockClear()
  removeAuthor.mockClear()
  let authorVisible = false
  vi.mocked(actor.messages.deliver).mockImplementationOnce(async () => {
    authorVisible = writeAuthor.mock.calls.length === 1
    throw new DeliveryError('unknown', 'lost response')
  })
  await expect(startSideChat(actor, input)).rejects.toThrow('lost response')
  expect(authorVisible).toBe(true)
  const [{ uuid, sessionId }] = vi.mocked(actor.messages.deliver).mock.calls[0]
  expect(writeAuthor).toHaveBeenCalledWith(expect.objectContaining({ id: uuid, sessionId, userId: 'alice' }))
  expect(removeAuthor).not.toHaveBeenCalled()
})

it('does not dispatch when author persistence fails and leaves the opening retryable', async () => {
  const { actor, input, metadata } = fixture()
  writeAuthor.mockRejectedValueOnce(new Error('db unavailable'))
  await expect(startSideChat(actor, input)).rejects.toMatchObject({ accepted: false })
  expect(actor.messages.deliver).not.toHaveBeenCalled()
  expect(Object.keys(metadata)).toEqual(['parent'])
  await startSideChat(actor, input)
  expect(actor.messages.deliver).toHaveBeenCalledTimes(1)
})

it('rolls back the opening author if the dispatch marker cannot be persisted', async () => {
  const { actor, input, metadata } = fixture()
  removeAuthor.mockClear()
  vi.mocked(actor.sessions.updateMetadata).mockRejectedValueOnce(new Error('index unavailable'))
  await expect(startSideChat(actor, input)).rejects.toMatchObject({ accepted: false })
  expect(removeAuthor).toHaveBeenCalledOnce()
  expect(actor.messages.deliver).not.toHaveBeenCalled()
  expect(Object.keys(metadata)).toEqual(['parent'])
})

it('reserves one child when two different opening requests race for the same discussion', async () => {
  const { actor, input } = fixture()
  const results = await Promise.allSettled([
    startSideChat(actor, input),
    startSideChat(actor, { ...input, userId: 'bob', requestId: randomUUID() }),
  ])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(actor.sessions.fork).toHaveBeenCalledTimes(1)
  expect(actor.messages.deliver).toHaveBeenCalledTimes(1)
})

it('uses the persisted opening on a lost response without looking up all children again', async () => {
  const { actor, input } = fixture()
  vi.mocked(actor.messages.deliver).mockImplementationOnce(async ({ sessionId, uuid, content }) => {
    vi.mocked(actor.messages.findLastEntry).mockResolvedValueOnce({
      type: 'user', sessionId, uuid: uuid!, parentUuid: null, timestamp: new Date().toISOString(), message: { content },
    })
    throw new DeliveryError('unknown', 'lost response')
  })
  const child = await startSideChat(actor, input)
  expect((await actor.sessions.metadata(child.id))?.sideChat?.pending).toBe(false)
  expect(actor.sessions.readMetadata).toHaveBeenCalledOnce()
  expect(actor.messages.deliver).toHaveBeenCalledOnce()
})
