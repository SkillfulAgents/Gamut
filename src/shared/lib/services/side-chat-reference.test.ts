import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createFakeAgentActor, createFakeRegistry } from '@shared/lib/agent-actor/testing/fake-agent-actor'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { prepareReference, readSharedSideChat } from './side-chat-reference'

function fixture() {
  const messageUuid = randomUUID()
  const anchorMessageUuid = randomUUID()
  const throughMessageUuid = randomUUID()
  const reference = { version: 1, childId: 'child', throughMessageUuid }
  let stored = ''
  const turns = vi.fn(async (_id: string, _parent: string, _before?: string, through?: string) =>
    through === throughMessageUuid
      ? [{ uuid: through, type: 'assistant' as const, timestamp: new Date().toISOString(), text: 'Shared answer' }]
      : [],
  )
  const actor = createFakeRegistry([
    createFakeAgentActor('agent', {
      sessions: {
        isKnown: async (id) => id === 'parent',
        metadata: async (id) =>
          id === 'child' || id === 'pending'
            ? {
                name: 'Our topic',
                sideChat: { parentSessionId: 'parent', anchorMessageUuid, pending: id === 'pending' },
              }
            : null,
      },
      messages: {
        sideChatTurns: turns,
        findLastEntry: async () => ({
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
    messageUuid,
    reference,
    anchorMessageUuid,
    turns,
    save: (text: string) => {
      stored = text
    },
  }
}

it('shares the host-resolved cutoff, preserves commentary and resolves only the exact posted card', async () => {
  const { actor, messageUuid, reference, anchorMessageUuid, turns, save } = fixture()
  const suffix = await prepareReference(actor, 'parent', messageUuid, reference)
  expect(suffix).toContain('Shared answer')
  save('Please review' + suffix)
  expect(parseUserMessageParts('Please review' + suffix)).toMatchObject({
    text: 'Please review',
    sideChatReference: { ...reference, title: 'Our topic', anchorMessageUuid },
  })
  const page = await readSharedSideChat(actor, 'parent', messageUuid)
  expect(page?.turns[0].text).toBe('Shared answer')
  expect(turns).toHaveBeenLastCalledWith('child', 'parent', undefined, reference.throughMessageUuid)
  expect(await readSharedSideChat(actor, 'parent', randomUUID())).toBeNull()
  expect(await readSharedSideChat(actor, 'other', messageUuid)).toBeNull()
  save('no reference')
  expect(await readSharedSideChat(actor, 'parent', messageUuid)).toBeNull()
})

it('refuses unrelated, fabricated, uncommitted and stale cards before sending', async () => {
  const { actor, messageUuid, reference, turns } = fixture()
  for (const card of [
    { ...reference, childId: 'missing' },
    { ...reference, childId: 'pending' },
    { ...reference, title: 'fake' },
    { ...reference, version: 2 },
  ]) {
    expect(await prepareReference(actor, 'parent', messageUuid, card)).toBeNull()
  }
  expect(await prepareReference(actor, 'other', messageUuid, reference)).toBeNull()
  expect(turns).not.toHaveBeenCalled()
  expect(
    await prepareReference(actor, 'parent', messageUuid, { ...reference, throughMessageUuid: randomUUID() }),
  ).toBeNull()
})
