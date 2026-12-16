import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import { createInMemorySessionStore } from '@shared/lib/agent-actor/testing/in-memory-session-store'
import { transcriptPath, type SessionStore } from '@shared/lib/agent-actor/session-store'
import { matchesTranscriptQuery } from '@shared/lib/agent-actor/transcript-query'
import { findLastSessionEntry, getSessionMessagesPage } from './session-service'
import { tagSideChatSend } from './side-chat-context'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { prepareReference, readSharedSideChat } from './side-chat-reference'

const discussionId = randomUUID()
const anchorMessageUuid = randomUUID()
const reference = { version: 2 as const, discussionId }
const key = { agentSlug: 'agent', sessionId: 'parent', parentMessageUuid: discussionId }
const messageUuid = randomUUID()

vi.mock('../session-threads/thread-service', () => ({
  getThread: async (id: typeof key) =>
    id.agentSlug === key.agentSlug && id.sessionId === key.sessionId && id.parentMessageUuid === key.parentMessageUuid
      ? { anchorMessageUuid, childId: 'child' }
      : null,
  getThreadSource: async () => ({ entry: { type: 'assistant', message: { content: 'Original answer' } } }),
  threadReplyPage: async () => ({ replies: [] }),
}))

function fixture(store?: SessionStore) {
  let stored = ''
  const turns = vi.fn(async () => [
    { uuid: randomUUID(), type: 'assistant' as const, timestamp: new Date().toISOString(), text: 'Shared answer' },
  ])
  const actor = createFakeRegistry([
    createFakeAgentActor('agent', {
      sessions: {
        isKnown: async (id) => id === 'parent',
        metadata: async (id) =>
          id === 'child'
            ? {
                name: 'Our topic',
                sideChat: { parentSessionId: 'parent', anchorMessageUuid, discussionId, pending: false },
              }
            : null,
      },
      messages: {
        sideChatTurns: turns,
        findLastEntry: store
          ? (id, query) => findLastSessionEntry(store, id, matchesTranscriptQuery(query))
          : async () => ({
              type: 'user',
              uuid: messageUuid,
              sessionId: 'parent',
              parentUuid: null,
              timestamp: new Date().toISOString(),
              message: { content: [{ type: 'text', text: stored }] },
            }),
      },
    }),
  ]).get('agent')
  return {
    actor,
    turns,
    save: (text: string) => {
      stored = text
    },
  }
}

it('shares only the authorized title and preserves the sender’s commentary', async () => {
  const { actor, turns, save } = fixture()
  const suffix = await prepareReference(actor, 'parent', messageUuid, reference)
  expect(suffix).not.toContain('Shared answer')
  expect(turns).not.toHaveBeenCalled()
  save('Please review' + suffix)
  expect(parseUserMessageParts('Please review' + suffix)).toMatchObject({
    text: 'Please review',
    sideChatReference: { ...reference, title: 'Our topic', anchorMessageUuid },
  })
  expect((await readSharedSideChat(actor, 'parent', messageUuid))?.turns[0].text).toBe('Shared answer')
  expect(await readSharedSideChat(actor, 'parent', randomUUID())).toBeNull()
  expect(await readSharedSideChat(actor, 'other', messageUuid)).toBeNull()
  save('no reference')
  expect(await readSharedSideChat(actor, 'parent', messageUuid)).toBeNull()
})

it('refuses fabricated, unrecognized and cross-parent links before sending', async () => {
  const { actor, turns } = fixture()
  for (const card of [
    { ...reference, discussionId: randomUUID() },
    { ...reference, title: 'fake' },
    { ...reference, version: 1 },
  ])
    expect(await prepareReference(actor, 'parent', messageUuid, card)).toBeNull()
  expect(await prepareReference(actor, 'other', messageUuid, reference)).toBeNull()
  expect(turns).not.toHaveBeenCalled()
})

it('correlates queued shares through a reload and cursor seek without accepting copied markers', async () => {
  const store = createInMemorySessionStore('agent')
  const { actor } = fixture(store)
  const card = 'Please review' + (await prepareReference(actor, 'parent', messageUuid, reference))
  const send = tagSideChatSend(messageUuid, card)
  const copyUuid = randomUUID()
  const rows = [send, tagSideChatSend(copyUuid, send, false)].map((text) => ({
    type: 'attachment',
    uuid: randomUUID(),
    sessionId: 'parent',
    timestamp: new Date().toISOString(),
    attachment: {
      type: 'queued_command',
      source_uuid: randomUUID(),
      commandMode: 'prompt',
      prompt: [{ type: 'text', text }],
    },
  }))
  await store.files.putDoc(transcriptPath(store, 'parent'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const newest = await getSessionMessagesPage(store, 'parent', { limit: 1 })
  expect(newest.messages[0].id).toBe(copyUuid)
  expect((await getSessionMessagesPage(store, 'parent', { limit: 1, cursor: newest.nextCursor! })).messages[0].id).toBe(
    messageUuid,
  )
  expect(await readSharedSideChat(actor, 'parent', messageUuid)).toMatchObject({ kind: 'thread', anchorMessageUuid })
  for (const uuid of [copyUuid, rows[0].attachment.source_uuid, randomUUID()]) {
    expect(await readSharedSideChat(actor, 'parent', uuid)).toBeNull()
  }
})
