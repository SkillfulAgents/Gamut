// @libsql-must-pass
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { agents, sessionThreadReplies, sessionThreads, user } from '../db/schema'
import { addThreadReply, bindThreadChild, getThreadReply } from '../session-threads/thread-service'
import { createFakeAgentActor, createFakeRegistry } from '../agent-actor/testing/fake-agent-actor'
import type { AgentOperations } from '../agent-actor'
import { parseUserMessageParts } from '../utils/user-message-parts'
import { appendMentions } from '../utils/mentions'
import { readSideChatTurns, sideChatPrompt } from './side-chat-context'
import { tagSessionSend } from './session-send-identity'
import { mentionContext, prepareReference, readSharedSideChat } from './side-chat-reference'

const parent = 'main'
const child = randomUUID()
const discussionId = randomUUID()
const source = randomUUID()
const siblingId = randomUUID()
const when = (ms: number) => new Date(1730000000000 + ms).toISOString()
const earlier = Array.from({ length: 60 }, (_, i) => ({
  id: randomUUID(),
  createdAt: when(i),
  text: i ? String(i) : '[Attached files:]\n- budget.pdf',
  invokeAgent: false,
}))
earlier[58].text = appendMentions('@Maya <example>', [
  { kind: 'user', id: 'maya', name: 'Maya', email: 'maya@example.com' },
])
const invocation = { id: randomUUID(), createdAt: when(60), text: '@Piper check this', invokeAgent: true }
const later = { id: randomUUID(), createdAt: when(70), text: 'Do not include this', invokeAgent: false }
const replies = [...earlier, invocation, later]

let database: TestDatabase
vi.mock('../db', () => ({
  get db() {
    return database.db
  },
}))
const key = { agentSlug: 'agent', sessionId: parent, discussionId }

beforeEach(async () => {
  database = await createTestDatabase()
  const { db } = database
  await db.insert(agents).values({ slug: 'agent', name: 'Piper', createdAt: new Date(), runtime: 'local' })
  await db.insert(user).values({ id: 'maya', name: 'Maya', email: 'maya@example.com' })
  await db.insert(sessionThreads).values({
    ...key,
    anchorMessageUuid: source,
    childId: child,
    createdAt: new Date(when(0)),
    taggedUserIds: '[]',
  })
  await db.insert(sessionThreadReplies).values(
    replies.map((reply) => ({
      ...key,
      userId: 'maya',
      id: reply.id,
      text: reply.text,
      createdAt: new Date(reply.createdAt),
      invocationStatus: reply.invokeAgent ? ('delivered' as const) : null,
    })),
  )
  await addThreadReply({
    ...key,
    requestId: randomUUID(),
    userId: 'maya',
    anchorMessageUuid: source,
    discussionId: siblingId,
    text: 'Sibling',
    taggedUserIds: [],
  })
})

afterEach(async () => {
  await database.close()
})

async function fixture() {
  const sideChat = { parentSessionId: parent, anchorMessageUuid: source, pending: false, discussionId }
  let known = true
  let current = child
  const messageUuid = randomUUID()
  const rows = new Map<string, string>()
  const answer = randomUUID()
  const initial = {
    type: 'user' as const,
    uuid: messageUuid,
    sessionId: child,
    timestamp: when(61),
    parentUuid: null,
    message: { content: '' },
  }
  const transcript = [
    {
      ...initial,
      type: 'assistant' as const,
      uuid: randomUUID(),
      timestamp: when(80),
      message: { content: 'Future answer' },
    },
    {
      ...initial,
      type: 'assistant' as const,
      uuid: answer,
      timestamp: when(62),
      message: { content: 'Shared answer' },
    },
    initial,
  ]
  const actor = createFakeRegistry([
    createFakeAgentActor('agent', {
      sessions: {
        isKnown: async (id, options) => (known && id === parent) || (id === current && !options?.excludeSideChats),
        metadata: async (id) =>
          id === current
            ? {
                creationSetup: { requestId: invocation.id, userId: 'maya', initialMessageUuid: messageUuid },
                sideChat,
              }
            : null,
      },
      messages: {
        sideChatTurns: async (_id, _parent, through, assistantOnly) =>
          readSideChatTurns(transcript, messageUuid, through, assistantOnly),
        findLastEntry: vi.fn<AgentOperations['messages']['findLastEntry']>(async (id, query) => {
          if (query.kind === 'message' && query.uuid === source && id === parent) {
            return { ...initial, sessionId: parent, type: 'assistant', uuid: source, message: { content: 'Question' } }
          }
          if (query.kind !== 'user' || !rows.has(query.uuid)) return null
          return { ...initial, sessionId: id, uuid: query.uuid, message: { content: rows.get(query.uuid)! } }
        }),
      },
    }),
  ]).get('agent')
  const suffix = await mentionContext(actor, parent, discussionId, invocation.id, messageUuid)
  initial.message.content = sideChatPrompt(
    { anchor: 'Question', anchorMessageUuid: source, afterBoundary: '', recent: '' },
    parent,
    invocation.text + suffix,
    true,
  )
  rows.set(messageUuid, initial.message.content)
  return {
    actor,
    sideChat,
    rows,
    messageUuid,
    answer,
    suffix,
    transcript,
    revoke: () => {
      known = false
    },
    rejoin: () => {
      current = randomUUID()
      return current
    },
  }
}

it('binds paged history to the exact stored mention, leaving the visible message and attachments intact', async () => {
  const { actor, messageUuid, rows, suffix } = await fixture()
  expect(suffix).toContain('read-side-chat.py ' + messageUuid)
  expect(suffix).toContain('Maya: 59')
  expect(suffix).not.toContain('budget.pdf')
  expect(suffix).not.toMatch(/maya@example.com|<example>/)
  expect(parseUserMessageParts(invocation.text + suffix)).toMatchObject({
    text: invocation.text,
    threadMention: { replyId: invocation.id },
  })
  const first = await readSharedSideChat(actor, child, messageUuid)
  expect(first?.turns.at(-1)).toMatchObject({ uuid: invocation.id, sender: 'Maya' })
  expect(first?.turns.at(-3)?.text).toBe('@Maya <example>')
  expect(first?.before).toBeDefined()
  const second = await readSharedSideChat(actor, child, messageUuid, first!.before)
  expect(second?.turns[0].text).toContain('budget.pdf')
  expect([...second!.turns, ...first!.turns].map((r) => r.uuid)).toEqual(replies.slice(0, -1).map((r) => r.id))
  expect(await readSharedSideChat(actor, child, messageUuid, later.id)).toBeNull()
  expect(await readSharedSideChat(actor, child, messageUuid, 'start:end')).toBeNull()
  expect(await readSharedSideChat(actor, parent, messageUuid)).toBeNull()
  const copy = randomUUID()
  rows.set(copy, rows.get(messageUuid)!)
  expect(await readSharedSideChat(actor, child, copy)).toBeNull()
  rows.set(messageUuid, suffix.replace(invocation.id, later.id))
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
  rows.set(messageUuid, suffix.replace(discussionId, siblingId))
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
})

it('keeps earlier cutoffs fixed when a plain follow-up reads newer conversation', async () => {
  const { actor, rows, messageUuid, sideChat } = await fixture()
  const next = await addThreadReply({
    ...key,
    requestId: randomUUID(),
    anchorMessageUuid: source,
    taggedUserIds: [],
    userId: 'maya',
    invokeAgent: true,
    followUp: true,
    text: 'What changed?',
  })
  const uuid = (await getThreadReply(key, next.id))!.deliveryUuid!
  const suffix = await mentionContext(actor, parent, discussionId, next.id, uuid)
  expect(suffix).toContain('Only the current reply requests action')
  rows.set(uuid, 'What changed?' + suffix)
  sideChat.pending = true
  expect(await readSharedSideChat(actor, child, uuid)).toBeNull()
  sideChat.pending = false
  const recent = await readSharedSideChat(actor, child, uuid)
  expect(recent?.turns.at(-2)?.uuid).toBe(later.id)
  expect((await readSharedSideChat(actor, child, messageUuid))?.turns.at(-1)?.uuid).toBe(invocation.id)
  await database.db.delete(sessionThreads)
  expect(await readSharedSideChat(actor, child, uuid, recent?.before)).toBeNull()
})

it('keeps distinct lookback boundaries when the SDK merges the opening and next request under one UUID', async () => {
  const { actor, rows, messageUuid } = await fixture()
  const reply = await addThreadReply({
    ...key,
    requestId: randomUUID(),
    anchorMessageUuid: source,
    userId: 'maya',
    taggedUserIds: [],
    invokeAgent: true,
    followUp: true,
    text: 'More',
  })
  const uuid = (await getThreadReply(key, reply.id))!.deliveryUuid!
  const suffix = await mentionContext(actor, parent, discussionId, reply.id, uuid)
  const lookup = vi.mocked(actor.messages.findLastEntry).mockResolvedValue({
    type: 'user',
    sessionId: child,
    uuid,
    mergedSendUuids: [messageUuid],
    parentUuid: null,
    timestamp: when(90),
    message: {
      content: [
        { type: 'text', text: rows.get(messageUuid)! + '\n' },
        { type: 'text', text: tagSessionSend(uuid, 'More' + suffix) },
      ],
    },
  })
  expect((await readSharedSideChat(actor, child, messageUuid))?.turns.at(-1)?.uuid).toBe(invocation.id)
  expect(lookup).toHaveBeenCalledWith(child, { kind: 'user', uuid: messageUuid, includeMerged: true })
  expect((await readSharedSideChat(actor, child, uuid))?.turns.at(-1)?.uuid).toBe(reply.id)
})

it('continues both cursors on long mixed pages with oversized answers and equal timestamps', async () => {
  const { actor, rows, transcript } = await fixture()
  const answers = Array.from({ length: 53 }, (_, index) => ({
    ...transcript[1],
    uuid: randomUUID(),
    timestamp: when(63 + index),
    message: { content: index % 4 === 0 ? 'x'.repeat(7999) : 'Answer ' + index },
  }))
  transcript.splice(0, 1, ...answers.toReversed())
  transcript.at(-2)!.timestamp = invocation.createdAt
  await database.db.delete(sessionThreadReplies).where(eq(sessionThreadReplies.id, later.id))
  const share = randomUUID()
  const card = { version: 2, discussionId }
  rows.set(share, 'Review' + (await prepareReference(actor, parent, share, card)))
  const expected = [...replies.slice(0, -1).map((r) => r.id), transcript.at(-2)!.uuid, ...answers.map((r) => r.uuid)]
  const collected: string[] = []
  let before: string | undefined
  do {
    const page = await readSharedSideChat(actor, parent, share, before)
    expect(page).not.toBeNull()
    expect(page!.turns.map((t) => t.text).join('').length).toBeLessThanOrEqual(24000)
    expect(page!.turns.length).toBeGreaterThan(0)
    collected.unshift(...page!.turns.map((r) => r.uuid))
    expect(collected.length).toBeLessThanOrEqual(expected.length)
    before = page!.before
  } while (before)
  expect(collected).toEqual(expected)
})

it('rereads live discussions, including later agent participation, without widening old pages or crossing siblings', async () => {
  const { actor, rows, transcript } = await fixture()
  const share = randomUUID()
  await database.db.update(sessionThreads).set({ childId: null })
  const live = { version: 2, discussionId }
  const suffix = await prepareReference(actor, parent, share, live)
  expect(suffix).toContain('read-side-chat.py ' + share)
  expect(suffix).not.toContain('throughMessageUuid')
  expect(suffix).not.toContain('Future answer')
  rows.set(share, 'Review' + suffix)
  const peopleOnly = await readSharedSideChat(actor, parent, share)
  expect(peopleOnly?.turns.at(-1)?.uuid).toBe(later.id)
  await bindThreadChild(key, child)
  const first = await readSharedSideChat(actor, parent, share)
  expect(first?.turns.at(-1)?.text).toBe('Future answer')
  expect(first?.before).toBeTruthy()
  const after = await addThreadReply({
    ...key,
    requestId: randomUUID(),
    anchorMessageUuid: source,
    userId: 'maya',
    text: 'New decision',
    taggedUserIds: [],
  })
  transcript.unshift({
    ...transcript[0],
    uuid: randomUUID(),
    timestamp: new Date(Date.now() + 1).toISOString(),
    message: { content: 'Follow-up answer' },
  })
  const refreshed = await readSharedSideChat(actor, parent, share)
  expect(refreshed?.turns.slice(-2).map((t) => t.text)).toEqual(['New decision', 'Follow-up answer'])
  const older = await readSharedSideChat(actor, parent, share, first!.before)
  const ids = [...older!.turns, ...first!.turns].map((t) => t.uuid)
  expect(new Set(ids).size).toBe(replies.length + 2)
  expect(ids).toHaveLength(replies.length + 2)
  expect(ids).not.toContain(after.id)
  expect(await readSharedSideChat(actor, parent, share, 'bad')).toBeNull()
  const copy = randomUUID()
  rows.set(copy, rows.get(share)!)
  expect(await readSharedSideChat(actor, parent, copy)).toBeNull()
  expect(await prepareReference(actor, parent, share, { ...live, discussionId: randomUUID() })).toBeNull()
  expect(await prepareReference(actor, parent, share, { ...live, throughMessageUuid: later.id })).toBeNull()
  await database.db.delete(sessionThreads)
  expect(await readSharedSideChat(actor, parent, share)).toBeNull()
})

it.each(['people', 'agent'])(
  'pins an untouched %s stream across a page break until a fresh live read',
  async (held) => {
    const { actor, rows, transcript } = await fixture()
    const answer = transcript[0]
    if (held === 'people') {
      transcript.unshift(
        ...Array.from({ length: 5 }, (_, index) => ({
          ...answer,
          uuid: randomUUID(),
          timestamp: when(200 - index),
          message: { content: 'x'.repeat(7900) },
        })),
      )
    } else {
      for (const entry of transcript) entry.timestamp = when(-1)
    }
    const share = randomUUID()
    rows.set(share, 'Review' + (await prepareReference(actor, parent, share, { version: 2, discussionId })))
    const first = await readSharedSideChat(actor, parent, share)
    expect(first?.before).toBeTruthy()
    const priorAnswerCount = transcript.length - 1
    const privateTurn = await addThreadReply({
      ...key,
      requestId: randomUUID(),
      anchorMessageUuid: source,
      userId: 'maya',
      text: 'Next read',
      taggedUserIds: [],
    })
    const newId = randomUUID()
    transcript.unshift({ ...answer, uuid: newId, timestamp: new Date(Date.now() + 100).toISOString() })
    let cursor = first!.before
    const ids = first!.turns.map((t) => t.uuid)
    while (cursor) {
      const next = await readSharedSideChat(actor, parent, share, cursor)
      expect(next).not.toBeNull()
      ids.unshift(...next!.turns.map((t) => t.uuid))
      expect(ids.length).toBeLessThanOrEqual(priorAnswerCount + replies.length)
      cursor = next!.before
    }
    expect(new Set(ids).size).toBe(priorAnswerCount + replies.length)
    expect(ids).not.toContain(newId)
    expect(ids).not.toContain(privateTurn.id)
    const latest = await readSharedSideChat(actor, parent, share)
    expect(latest?.turns.slice(-2).map((t) => t.uuid)).toEqual([privateTurn.id, newId])
  },
)

it('labels canceled requests as context and denies reads using the canceled request itself', async () => {
  const { actor, rows, messageUuid } = await fixture()
  await database.db
    .update(sessionThreadReplies)
    .set({ invocationStatus: 'cancelled' })
    .where(eq(sessionThreadReplies.id, invocation.id))
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
  const next = await addThreadReply({
    ...key,
    requestId: randomUUID(),
    anchorMessageUuid: source,
    userId: 'maya',
    text: 'Next request',
    invokeAgent: true,
    followUp: true,
    taggedUserIds: [],
  })
  const uuid = (await getThreadReply(key, next.id))!.deliveryUuid!
  const suffix = await mentionContext(actor, parent, discussionId, next.id, uuid)
  expect(suffix).toContain('[Agent request canceled]')
  rows.set(uuid, 'Next request' + suffix)
  const returned = await readSharedSideChat(actor, child, uuid)
  expect(returned?.turns.find((t) => t.uuid === invocation.id)?.text).toContain('[Agent request canceled]')
})

it('rechecks parent access on every page of a live link and of an in-thread request', async () => {
  const { actor, rows, messageUuid, revoke } = await fixture()
  const share = randomUUID()
  rows.set(share, 'Review' + (await prepareReference(actor, parent, share, { version: 2, discussionId })))
  const main = await readSharedSideChat(actor, parent, share)
  const inThread = await readSharedSideChat(actor, child, messageUuid)
  expect(main?.before).toBeTruthy()
  expect(inThread?.before).toBeTruthy()
  revoke()
  expect(await readSharedSideChat(actor, parent, share, main!.before)).toBeNull()
  expect(await readSharedSideChat(actor, child, messageUuid, inThread!.before)).toBeNull()
})

it('permits an opening before acknowledgment only while the exact posted request is still pending', async () => {
  const { actor, rows, messageUuid, sideChat } = await fixture()
  sideChat.pending = true
  await database.db.update(sessionThreads).set({ childId: null })
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
  await database.db
    .update(sessionThreadReplies)
    .set({ invocationStatus: 'pending' })
    .where(eq(sessionThreadReplies.id, invocation.id))
  expect((await readSharedSideChat(actor, child, messageUuid))?.turns.at(-1)?.uuid).toBe(invocation.id)
  const second = await addThreadReply({
    ...key,
    requestId: randomUUID(),
    anchorMessageUuid: source,
    userId: 'maya',
    text: 'Other',
    invokeAgent: true,
    taggedUserIds: [],
  })
  rows.set(messageUuid, rows.get(messageUuid)!.replace(invocation.id, second.id))
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
  await bindThreadChild(key, child)
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
})

it('refuses an incorrect delivery ID or a child with a different source', async () => {
  const { actor, rows, messageUuid } = await fixture()
  const share = randomUUID()
  rows.set(share, 'Review' + (await prepareReference(actor, parent, share, { version: 2, discussionId })))
  await database.db
    .update(sessionThreadReplies)
    .set({ deliveryUuid: randomUUID() })
    .where(eq(sessionThreadReplies.id, invocation.id))
  expect(await readSharedSideChat(actor, child, messageUuid)).toBeNull()
  await database.db.update(sessionThreads).set({ anchorMessageUuid: randomUUID() })
  expect(await readSharedSideChat(actor, parent, share)).toBeNull()
  expect(await prepareReference(actor, parent, share, { version: 2, discussionId })).toBeNull()
})

it('keeps the live discussion when the agent leaves and resolves only its replacement after rejoining', async () => {
  const { actor, rows, transcript, rejoin } = await fixture()
  const share = randomUUID()
  rows.set(share, 'Review' + (await prepareReference(actor, parent, share, { version: 2, discussionId })))
  for (const entry of transcript) entry.timestamp = when(-1)
  const first = await readSharedSideChat(actor, parent, share)
  expect(first?.before).toContain(transcript[0].uuid)
  await database.db.update(sessionThreads).set({ childId: null })
  const people = await readSharedSideChat(actor, parent, share)
  expect(people?.turns.at(-1)?.uuid).toBe(later.id)
  expect(await readSharedSideChat(actor, parent, share, first!.before)).toBeNull()
  const replacement = rejoin()
  transcript.splice(0, 2, {
    ...transcript[0],
    uuid: randomUUID(),
    sessionId: replacement,
    timestamp: when(80),
    message: { content: 'New answer' },
  })
  await bindThreadChild(key, replacement)
  const fresh = await readSharedSideChat(actor, parent, share)
  expect(fresh?.turns.filter((t) => t.type === 'assistant').map((t) => t.text)).toEqual(['New answer'])
  expect(await readSharedSideChat(actor, parent, share, first!.before)).toBeNull()
})

it('continues oversized assistant turns through the live cursor without dropping or duplicating text', async () => {
  const { referenceCursor } = await import('./side-chat-reference')
  const { actor, rows, transcript } = await fixture()
  const share = randomUUID()
  rows.set(share, 'Review' + (await prepareReference(actor, parent, share, { version: 2, discussionId })))
  const long = 'x'.repeat(8500) + 'Decision: see /workspace/report.pdf'
  const huge = 'Start ' + 'y'.repeat(25000) + '😀' + 'z'.repeat(23999)
  transcript[1].message.content = long
  transcript[0].message.content = huge
  const id = transcript[0].uuid
  let result = ''
  let before: string | undefined
  let pages = 0
  const seen: string[] = []
  do {
    const page = await readSharedSideChat(actor, parent, share, before)
    expect(page).not.toBeNull()
    expect(page!.turns.length).toBeGreaterThan(0)
    expect(page!.turns.map(row => row.text).join('').length).toBeLessThanOrEqual(24000)
    for (const row of page!.turns.toReversed()) {
      if (row.uuid === id) {
        expect(row.text.isWellFormed()).toBe(true)
        expect(row).toHaveProperty('textStart', huge.length - result.length - row.text.length)
        result = row.text + result
      } else {
        if (row.uuid === transcript[1].uuid) expect(row.text).toBe(long)
        seen.unshift(row.uuid)
      }
    }
    before = page!.before
    if (before) expect(referenceCursor.safeParse(before).success).toBe(true)
    expect(++pages).toBeLessThan(10)
  } while (before)
  expect(result).toBe(huge)
  expect(seen).toEqual([...replies.slice(0, -1).map(row => row.id), transcript[1].uuid, later.id])
  for (const bad of ['end:end:1', 'end:' + id + ':0', 'end:' + id + ':999999999999999'])
    expect(referenceCursor.safeParse(bad).success).toBe(false)
  expect(await readSharedSideChat(actor, parent, share, 'end:' + id + ':99999999')).toBeNull()
})
