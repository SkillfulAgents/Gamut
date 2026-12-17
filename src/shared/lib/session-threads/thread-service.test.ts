// @libsql-must-pass
/**
 * Threads on session messages: replies kept beside the transcript, and the
 * people each reply tells (the parent's author, who it tagged, who replied).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('@shared/lib/db', () => ({
  get db() {
    return testDb
  },
}))

import {
  addThreadReply as saveReply,
  findQueuedReply, settleQueuedReply, recordThreadCommand,
  getThread, getThreadReply, bindThreadChild, finishThreadInvocation, failInterruptedJoin, markThreadReserved, failUnreservedJoin, hasPendingJoin,
  deleteAgentThreadsStatements,
  deleteSessionThreads,
  getMessageAuthorUserId,
  listThreadParticipants,
  threadReplyPage,
  markThreadRead,
  listThreadSummaries,
  listThreadAnchors,
  threadSummariesQuery,
} from './thread-service'
import { belongsToThread } from './thread-schema'
import { appendMentions } from '../utils/mentions'
import { batch } from '../db/batch'
import { eq, sql } from 'drizzle-orm'
import { agentAcl, agents, llmConnections, messageAuthor, sessionThreads, sessionThreadReplies, sessionThreadReads, user } from '../db/schema'

const WEST = 'user-west'
const GRAHAM = 'user-graham'
const IDDO = 'user-iddo'
const AGENT = 'shared-agent'
const SESSION = 'session-1'
const PARENT = 'msg-parent'
const key = { agentSlug: AGENT, sessionId: SESSION, discussionId: 'thread-1' }
type SavedReply = Parameters<typeof saveReply>[0]
function addThreadReply(input: Omit<SavedReply, 'requestId' | 'anchorMessageUuid'> & {
  requestId?: string
  anchorMessageUuid?: string
}) {
  return saveReply({ requestId: crypto.randomUUID(), anchorMessageUuid: PARENT, ...input })
}

it('only the opening request can read its own child during dispatch', () => {
  const child = { parentSessionId: SESSION, discussionId: key.discussionId, anchorMessageUuid: PARENT, pending: true }
  expect(belongsToThread(child, key, PARENT)).toBe(false)
  expect(belongsToThread(child, key, PARENT, 'opening')).toBe(true)
  expect(belongsToThread({ ...child, preparing: true }, key, PARENT, 'opening')).toBe(false)
  expect(belongsToThread(child, key, 'another-source', 'opening')).toBe(false)
  expect(belongsToThread({ ...child, pending: false }, key, PARENT)).toBe(true)
})

describe('session threads', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    await testDb.insert(user).values([WEST, GRAHAM, IDDO].map((id) => ({ id, name: id.replace('user-', ''), email: `${id}@example.com` })))
    await testDb.insert(agents).values({ slug: AGENT, name: AGENT, createdAt: new Date(0), runtime: 'local' })
    await testDb.insert(agentAcl).values([WEST, GRAHAM, IDDO].map(userId => ({
      id: crypto.randomUUID(), userId, agentSlug: AGENT, role: 'user' as const, createdAt: new Date(0),
    })))
    // West wrote the message the thread is on.
    await testDb.insert(messageAuthor).values({ id: PARENT, sessionId: SESSION, agentSlug: AGENT, userId: WEST })
  })

  afterEach(async () => {
    await handle.close()
  })

  it('keeps model, source, child and readership separate for siblings on one answer', async () => {
    const first = { ...key, discussionId: crypto.randomUUID() }
    const second = { ...key, discussionId: crypto.randomUUID() }
    const send = (discussion: typeof key, model: string) => addThreadReply({
      ...discussion, anchorMessageUuid: PARENT, userId: WEST, text: 'hello', taggedUserIds: [], runtime: { model, effort: 'high' },
    })
    await send(first, 'before')
    await send(second, 'after')
    const last = await send(first, 'after')
    expect(await bindThreadChild(first, 'child')).toBe(true)
    expect(await bindThreadChild(first, 'other')).toBe(false)
    expect(await getThread(first)).toMatchObject({ anchorMessageUuid: PARENT, runtime: { model: 'before', effort: 'high' }, childId: 'child' })
    expect(await getThread(second)).toMatchObject({ anchorMessageUuid: PARENT, runtime: { model: 'after' }, childId: null })
    await markThreadRead(first, GRAHAM, last.id)
    expect(await listThreadSummaries(AGENT, SESSION, GRAHAM)).toMatchObject([
      { discussionId: first.discussionId, anchorMessageUuid: PARENT, replyCount: 2, model: 'before', unreadCount: 0, childId: 'child' },
      { discussionId: second.discussionId, model: 'after', unreadCount: 1 },
    ])
  })

  it('opens a thread without the connection when the session names one that is gone, as a later deletion leaves it', async () => {
    const at = new Date(0)
    await testDb.insert(llmConnections).values({ id: 'kept', name: 'Kept', provider: 'anthropic', config: '{}', createdAt: at, updatedAt: at })
    const pick = { model: 'some-model', effort: 'high', speed: 'fast' } as const
    const stored = (discussionId: string) =>
      testDb.select().from(sessionThreads).where(eq(sessionThreads.discussionId, discussionId)).get()
    const open = async (discussionId: string, llmProviderId: string) => {
      const thread = { ...key, discussionId }
      const reply = await addThreadReply({ ...thread, userId: WEST, text: 'hello', taggedUserIds: [], runtime: { ...pick, llmProviderId } })
      expect((await threadReplyPage(thread)).replies.map(r => r.id)).toEqual([reply.id])
      return stored(discussionId)
    }
    expect(await open('on-kept', 'kept')).toMatchObject({ ...pick, llmProviderId: 'kept' })
    expect(await open('on-gone', 'deleted-connection')).toMatchObject({ ...pick, llmProviderId: null })
    expect((await getThread({ ...key, discussionId: 'on-gone' }))?.runtime).toEqual({ ...pick, llmProviderId: null })

    await testDb.delete(llmConnections).where(eq(llmConnections.id, 'kept'))
    expect(await stored('on-kept')).toMatchObject({ ...pick, llmProviderId: null })
  })

  it('keeps truncated mention metadata out of the thread selector', async () => {
    const visible = '@Graham ' + 'x'.repeat(120)
    const text = appendMentions(visible, [{ kind: 'user', id: GRAHAM, name: 'Graham' }], { silent: true })
    await addThreadReply({ ...key, userId: WEST, text, taggedUserIds: [] })
    expect((await listThreadSummaries(AGENT, SESSION, GRAHAM))[0].lastReplyText).toBe(visible)
  })

  it('advances the two positions independently and rejects a delayed write for an old child', async () => {
    const first = await addThreadReply({ ...key, userId: WEST, text: 'hello', taggedUserIds: [] })
    await bindThreadChild(key, 'child')
    const mark = (viewer: string, count: number, childId = 'child') => markThreadRead(key, viewer, { childId, count })
    const badge = async (viewer: string, discussionId = key.discussionId) =>
      (await listThreadAnchors(AGENT, SESSION, viewer)).find(row => row.discussionId === discussionId)!
    expect(await mark(GRAHAM, 5)).toBe(true)
    expect(await badge(GRAHAM)).toMatchObject({ agentReadCount: 5, unreadCount: 1 })
    await markThreadRead(key, GRAHAM, first.id)
    await mark(GRAHAM, 4)
    expect(await badge(GRAHAM)).toMatchObject({ agentReadCount: 5, unreadCount: 0 })
    expect(await listThreadSummaries(AGENT, SESSION, GRAHAM)).toMatchObject([{ agentReadCount: 5 }])
    expect(await badge(IDDO)).toMatchObject({ agentReadCount: 0, unreadCount: 1 })
    expect(await mark('local', 2)).toBe(true)
    expect((await badge('local')).agentReadCount).toBe(2)
    expect(await testDb.select().from(sessionThreadReads)).toHaveLength(2)

    const sibling = { ...key, discussionId: 'other' }
    await addThreadReply({ ...sibling, userId: WEST, text: 'other', taggedUserIds: [] })
    await bindThreadChild(sibling, 'other-child')
    await markThreadRead(sibling, GRAHAM, { childId: 'other-child', count: 3 })
    await deleteSessionThreads(AGENT, ['child'])
    expect((await badge(GRAHAM, sibling.discussionId)).agentReadCount).toBe(3)
    await bindThreadChild(key, 'new-child')
    expect(await mark(GRAHAM, 6)).toBe(false)
    expect(await badge(GRAHAM)).toMatchObject({ agentReadCount: 0, unreadCount: 0 })
    expect(await mark(GRAHAM, 1, 'new-child')).toBe(true)
    expect((await badge(GRAHAM)).agentReadCount).toBe(1)
    await deleteSessionThreads(AGENT, [SESSION])
    expect(await mark(GRAHAM, 2, 'new-child')).toBe(false)
    expect(await testDb.select().from(sessionThreadReads)).toEqual([])
  })

  it('detaches only the deleted child and retains the discussion until parent deletion', async () => {
    await addThreadReply({ ...key, userId: WEST, text: 'question', taggedUserIds: [] })
    await bindThreadChild(key, 'child')
    await deleteSessionThreads('other-agent', ['child'])
    expect((await getThread(key))?.childId).toBe('child')
    await deleteSessionThreads(AGENT, ['child'])
    expect((await getThread(key))?.childId).toBeNull()
    expect((await threadReplyPage(key)).replies).toHaveLength(1)
    expect(await bindThreadChild(key, 'new-child')).toBe(true)
    await deleteSessionThreads(AGENT, [SESSION])
    expect(await getThread(key)).toBeNull()
    expect(await bindThreadChild(key, 'another')).toBe(false)
  })

  it('claims a mention once, retries only a definite failure and rejects changed requests', async () => {
    const requestId = crypto.randomUUID()
    const send = (text = '@Scout go') => addThreadReply({
      ...key, requestId, text, userId: WEST, taggedUserIds: [], invokeAgent: true,
    })
    const attempts = await Promise.all([send(), send(), send()])
    expect(attempts.filter(r => r.invoke)).toHaveLength(1)
    expect(attempts.filter(r => !r.replayed)).toHaveLength(1)
    expect(await getThreadReply(key, requestId)).toMatchObject({ userId: WEST, invokeAgent: true, invocationStatus: 'pending' })
    expect(await getThreadReply({ ...key, sessionId: 'other' }, requestId)).toBeNull()
    await expect(send('changed')).rejects.toThrow('Reply conflict')
    await finishThreadInvocation(key, requestId, 'failed')
    expect((await Promise.all([send(), send()])).filter(r => r.invoke)).toHaveLength(1)
    await finishThreadInvocation(key, requestId, 'delivered')
    expect(await send()).toMatchObject({ replayed: true, invoke: false, invocationStatus: 'delivered' })
    expect((await threadReplyPage(key)).replies).toHaveLength(1)
  })

  it('only releases an unreserved opening before the reservation transition', async () => {
    const requestId = crypto.randomUUID()
    const send = () => addThreadReply({
      ...key, requestId, userId: WEST, text: '@Scout go', taggedUserIds: [], invokeAgent: true,
    })
    await send()
    expect(await hasPendingJoin(key)).toBe(true)
    expect((await threadReplyPage(key)).replies[0].invocationStatus).toBe('pending')
    expect(await failUnreservedJoin(key, requestId)).toBe(true)
    await expect(markThreadReserved(key, requestId)).rejects.toThrow()
    expect(await send()).toMatchObject({ replayed: true, invoke: true })
    await markThreadReserved(key, requestId)
    expect(await failUnreservedJoin(key, requestId)).toBe(false)
    expect(await send()).toMatchObject({ invoke: false })
  })

  it('persists standalone replies without a synthetic account', async () => {
    const reply = await addThreadReply({ ...key, userId: 'local', taggedUserIds: [], text: 'file' })
    expect(await getThreadReply(key, reply.id)).toMatchObject({ userId: 'local', invokeAgent: false })
    expect((await threadReplyPage(key)).replies[0].sender?.name).toBe('You')
    expect((await listThreadSummaries(AGENT, SESSION, 'local'))[0].unreadCount).toBe(0)
  })

  it('finds who wrote the parent message, in that session only', async () => {
    expect(await getMessageAuthorUserId(AGENT, SESSION, PARENT)).toBe(WEST)
    expect(await getMessageAuthorUserId(AGENT, 'other-session', PARENT)).toBeNull()
    expect(await getMessageAuthorUserId('other-agent', SESSION, PARENT)).toBeNull()
  })

  it('pins a shared page to insertion order and rejects foreign and newer cursors', async () => {
    const reply = (text: string) => addThreadReply({
      ...key, userId: WEST, taggedUserIds: [], text,
    })
    const first = await reply('earlier')
    const last = await reply('included')
    const newer = await reply('private')
    const earlier = (before?: string, scope = key) =>
      threadReplyPage(scope, before, 1, { through: last.id }).then(page => page.replies)
    expect((await earlier()).map(r => r.text)).toEqual(['included'])
    expect((await earlier(last.id)).map(r => r.id)).toEqual([first.id])
    expect(await earlier(newer.id)).toEqual([])
    expect(await earlier(undefined, { ...key, sessionId: 'wrong' })).toEqual([])
    expect(await earlier(undefined, { ...key, discussionId: 'wrong' })).toEqual([])
  })

  it('uses the same stable order for display, summary and a share while newer replies arrive', async () => {
    const add = (text: string) => addThreadReply({ ...key, userId: GRAHAM, taggedUserIds: [], text })
    const first = await add('first')
    await Promise.all(['a', 'b', 'c'].map(add))
    const last = await add('last')
    await testDb.update(sessionThreadReplies).set({ createdAt: new Date(0) })
    await testDb.update(sessionThreadReplies).set({ createdAt: new Date(1000) }).where(eq(sessionThreadReplies.id, first.id))
    const [summary] = await listThreadSummaries(AGENT, SESSION, WEST)
    expect(summary).toMatchObject({ lastReplyText: 'last', lastReplyAt: new Date(0).toISOString() })
    const newest = await threadReplyPage(key, undefined, 2)
    expect(newest.replies.at(-1)?.id).toBe(last.id)
    await add('later')
    const middle = await threadReplyPage(key, newest.before!, 2)
    const oldest = await threadReplyPage(key, middle.before!, 2)
    expect(oldest.before).toBeNull()
    expect(oldest.replies).toHaveLength(1)
    expect(oldest.replies[0].id).toBe(first.id)
    const visible = [...oldest.replies, ...middle.replies, ...newest.replies]
    const shared = await threadReplyPage(key, undefined, 5, { through: last.id })
    expect(shared.replies).toEqual(visible)
    expect((await threadReplyPage({ ...key, discussionId: 'different' }, newest.before!)).replies).toEqual([])
  })

  it('keeps monotonic scoped receipts per viewer and excludes their own replies', async () => {
    const add = (userId: string, text: string) => addThreadReply({ ...key, userId, taggedUserIds: [], text })
    const first = await add(GRAHAM, 'first')
    const second = await add(IDDO, 'second')
    await add(WEST, 'own')
    await add(GRAHAM, 'z'.repeat(20_000))
    const summaries = async (viewer: string) => (await listThreadSummaries(AGENT, SESSION, viewer))[0]
    expect((await summaries(WEST)).unreadCount).toBe(3)
    expect((await summaries(WEST)).lastReplyText.length).toBeLessThanOrEqual(240)
    expect(await markThreadRead({ ...key, sessionId: 'other' }, WEST, first.id)).toBe(false)
    expect(await markThreadRead(key, WEST, second.id)).toBe(true)
    expect(await markThreadRead(key, WEST, first.id)).toBe(true)
    expect((await summaries(WEST)).unreadCount).toBe(1)
    expect((await summaries(GRAHAM)).unreadCount).toBe(2)
    await deleteSessionThreads(AGENT, [SESSION])
    expect(await testDb.select().from(sessionThreadReads)).toEqual([])
  })

  it('lists replies oldest first, with who wrote each', async () => {
    await addThreadReply({ ...key, userId: GRAHAM, text: 'first', taggedUserIds: [GRAHAM] })
    await addThreadReply({ ...key, userId: WEST, text: 'second', taggedUserIds: [] })

    const replies = (await threadReplyPage(key)).replies
    expect(replies[0].sender?.avatarColor).toBeDefined()
    expect(replies[0].sender).not.toHaveProperty('email')
    expect(replies.map((reply) => [reply.text, reply.sender?.name])).toEqual([['first', 'graham'], ['second', 'west']])
    expect(replies.every((reply) => reply.discussionId === key.discussionId)).toBe(true)
  })

  it('keeps who the parent tagged from the first reply only', async () => {
    await addThreadReply({ ...key, userId: GRAHAM, text: 'first', taggedUserIds: [GRAHAM, GRAHAM] })
    // A later reply cannot widen the thread: tagging people is the parent's to do.
    const reply = await addThreadReply({ ...key, userId: GRAHAM, text: 'again', taggedUserIds: [IDDO] })

    const [thread] = await testDb.select().from(sessionThreads).all()
    expect(JSON.parse(thread.taggedUserIds)).toEqual([GRAHAM])
    expect(await listThreadParticipants(key, WEST, reply.id, GRAHAM)).toEqual([WEST])
  })

  it('counts the parent author, the tagged and every replier once each', async () => {
    await addThreadReply({ ...key, userId: GRAHAM, text: 'hi', taggedUserIds: [GRAHAM] })
    await addThreadReply({ ...key, userId: IDDO, text: 'joining', taggedUserIds: [] })
    const reply = await addThreadReply({ ...key, userId: GRAHAM, text: 'welcome', taggedUserIds: [] })

    expect((await listThreadParticipants(key, WEST, reply.id, GRAHAM)).sort()).toEqual([IDDO, WEST].sort())
    await markThreadRead(key, WEST, reply.id)
    expect(await listThreadParticipants(key, WEST, reply.id, GRAHAM)).toEqual([IDDO])
  })

  it('includes a tagged person before they reply and skips people who join later', async () => {
    const first = await addThreadReply({ ...key, userId: WEST, text: 'first', taggedUserIds: [IDDO] })
    await addThreadReply({ ...key, userId: GRAHAM, text: 'later', taggedUserIds: [] })
    expect(await listThreadParticipants(key, WEST, first.id, WEST)).toEqual([IDDO])
  })

  it('reads a tagged list that no longer parses as empty', async () => {
    await testDb.insert(sessionThreads).values({ ...key, anchorMessageUuid: PARENT, taggedUserIds: 'not json', createdAt: new Date() })
    const reply = await addThreadReply({ ...key, userId: GRAHAM, text: 'reply', taggedUserIds: [] })
    expect(await listThreadParticipants(key, WEST, reply.id, GRAHAM)).toEqual([WEST])
  })

  it('summarizes each thread with its count, last reply and latest repliers', async () => {
    await addThreadReply({ ...key, userId: GRAHAM, text: 'a', taggedUserIds: [GRAHAM] })
    await addThreadReply({ ...key, userId: IDDO, text: 'b', taggedUserIds: [] })
    await addThreadReply({ ...key, userId: GRAHAM, text: 'c', taggedUserIds: [] })
    await addThreadReply({ ...key, discussionId: 'thread-other', userId: WEST, text: 'd', taggedUserIds: [] })

    const summaries = new Map((await listThreadSummaries(AGENT, SESSION, WEST)).map((summary) => [summary.discussionId, summary]))
    expect(summaries.get(key.discussionId)?.replyCount).toBe(3)
    expect(summaries.get(key.discussionId)?.repliers.map((person) => person.id)).toEqual([GRAHAM, IDDO])
    expect(summaries.get('thread-other')?.replyCount).toBe(1)
    expect(await listThreadSummaries(AGENT, 'other-session', WEST)).toEqual([])
  })

  it('bounds summary payload and drawer reads for 1,000 full-size replies in ten threads', async () => {
    await testDb.insert(sessionThreads).values(Array.from({ length: 10 }, (_, i) => ({
      ...key, discussionId: 'thread-' + i, anchorMessageUuid: PARENT, taggedUserIds: '[]', createdAt: new Date(),
    })))
    // One insert keeps the fixture cheap on both drivers. Count actual rows and
    // text returned across the DB boundary instead of timing a shared runner.
    await testDb.run(sql`
      with recursive seq(n) as (select 1 union all select n + 1 from seq where n < 1000)
      insert into session_thread_replies (id, agent_slug, session_id, discussion_id, user_id, text, created_at)
      select 'reply-' || n, ${AGENT}, ${SESSION}, 'thread-' || (n % 10),
        case n % 3 when 0 then ${WEST} when 1 then ${GRAHAM} else ${IDDO} end,
        ${'x'.repeat(20_000)}, 0
      from seq
    `)
    const rows = await threadSummariesQuery(AGENT, SESSION, WEST).all()
    expect(rows).toHaveLength(30)
    expect(rows.every(row => row.replyCount === 100)).toBe(true)
    expect(rows.reduce((sum, row) => sum + row.lastReplyText.length, 0)).toBeLessThanOrEqual(7_200)

    const thread = { ...key, discussionId: 'thread-0' }
    const latest = await threadReplyPage(thread)
    expect(latest.replies).toHaveLength(50)
    expect(latest.replies.at(-1)?.id).toBe('reply-1000')
    expect(latest.before).toBe('reply-510')
    const previous = await threadReplyPage(thread, latest.before!)
    expect(previous.before).toBeNull()
    expect(previous.replies).toHaveLength(50)
    expect(previous.replies.at(-1)?.id).toBe('reply-500')
  })

  it('reads counts from the covering index and looks up only the latest body for each preview', async () => {
    const query = threadSummariesQuery(AGENT, SESSION, WEST)
    const plan = await testDb.all<{ detail: string }>(sql`explain query plan ${query.getSQL()}`)
    const details = plan.map(row => row.detail)
    expect(details).toContainEqual(expect.stringContaining('SEARCH session_thread_replies USING COVERING INDEX session_thread_replies_thread_idx (agent_slug=? AND session_id=?'))
    expect(details).toContainEqual(expect.stringContaining('SEARCH session_thread_replies USING INTEGER PRIMARY KEY'))
    expect(details.some(row => row.startsWith('SCAN session_thread_replies'))).toBe(false)
  })

  it('caps summary rows at three distinct recent writers and uses one profile lookup across threads', async () => {
    const profiles = await import('../services/user-profile-service')
    const lookup = vi.spyOn(profiles, 'getUserSummaries')
    try {
      await testDb.insert(user).values({ id: 'fourth', name: 'Fourth', email: 'fourth@example.test' })
      for (const userId of ['fourth', WEST, IDDO, GRAHAM, IDDO]) {
        await addThreadReply({ ...key, userId, text: userId, taggedUserIds: [] })
      }
      await addThreadReply({ ...key, discussionId: 'other', userId: WEST, text: 'other', taggedUserIds: [] })
      expect(await threadSummariesQuery(AGENT, SESSION, GRAHAM).all()).toHaveLength(4)
      const summaries = await listThreadSummaries(AGENT, SESSION, GRAHAM)
      expect(summaries[1].repliers.map(person => person.id)).toEqual([IDDO, GRAHAM, WEST])
      expect(lookup).toHaveBeenCalledOnce()
    } finally {
      lookup.mockRestore()
    }
  })

  it('goes with its session, and with its agent', async () => {
    await addThreadReply({ ...key, userId: GRAHAM, text: 'a', taggedUserIds: [GRAHAM] })
    await addThreadReply({ ...key, sessionId: 'session-2', userId: GRAHAM, text: 'b', taggedUserIds: [] })

    await deleteSessionThreads(AGENT, [SESSION])
    expect((await threadReplyPage(key))?.replies).toEqual([])
    expect(await testDb.select().from(sessionThreads).all()).toHaveLength(1)

    await batch([...deleteAgentThreadsStatements(AGENT)])
    expect((await threadReplyPage({ ...key, sessionId: 'session-2' })).replies).toEqual([])
    expect(await testDb.select().from(sessionThreads).all()).toEqual([])
  })

  it.each(['pending', 'queued'])('pickup while %s permanently removes the cancellation handle', async phase => {
    const child = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    await addThreadReply({ ...key, requestId, userId: WEST, text: 'Follow up', taggedUserIds: [], invokeAgent: true, followUp: true })
    await bindThreadChild(key, child)
    const uuid = (await getThreadReply(key, requestId))!.deliveryUuid!
    if (phase === 'queued') await finishThreadInvocation(key, requestId, 'delivered', uuid)
    expect(await recordThreadCommand(AGENT, 'other', uuid, 'started')).toBeUndefined()
    expect(await recordThreadCommand(AGENT, child, uuid, 'started')).toMatchObject({ discussionId: key.discussionId })
    await finishThreadInvocation(key, requestId, 'delivered', uuid)
    expect(await recordThreadCommand(AGENT, child, uuid, 'started')).toBeUndefined()
    const receipt = await getThreadReply(key, requestId)
    expect(receipt?.invocationStatus).toBe('delivered')
    expect(receipt?.queuedUuid).toBeUndefined()
    expect(await findQueuedReply(AGENT, key.sessionId, child, uuid, WEST)).toBeNull()
  })

  it.each(['pending', 'queued'])('persists Stop discards while delivery is %s, scoped to the connected child', async (phase) => {
    const childId = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    await addThreadReply({
      ...key, requestId, userId: WEST, text: 'Stop this run', taggedUserIds: [], invokeAgent: true, followUp: true,
    })
    await bindThreadChild(key, childId)
    const uuid = (await getThreadReply(key, requestId))!.deliveryUuid!
    if (phase === 'queued') await finishThreadInvocation(key, requestId, 'delivered', uuid)
    expect(await recordThreadCommand(AGENT, 'other', uuid, 'discarded')).toBeUndefined()
    expect(await recordThreadCommand('other', childId, uuid, 'discarded')).toBeUndefined()
    expect(await recordThreadCommand(AGENT, childId, uuid, 'discarded')).toMatchObject({
      sessionId: SESSION, discussionId: key.discussionId, userId: WEST,
    })
    await finishThreadInvocation(key, requestId, 'delivered', uuid)
    expect(await recordThreadCommand(AGENT, childId, uuid, 'discarded')).toBeUndefined()
    expect(await getThreadReply(key, requestId)).toMatchObject({ invocationStatus: 'cancelled', text: 'Stop this run' })
  })

  it.each(['pending', 'uncertain'] as const)('only reopens a %s first claim proven to be pre-dispatch', async (phase) => {
    const requestId = crypto.randomUUID()
    const send = (id: string, followUp = false) => addThreadReply({
      ...key, userId: WEST, text: '@Scout check', taggedUserIds: [], invokeAgent: true, requestId: id, followUp,
    })
    await send(requestId)
    await finishThreadInvocation(key, requestId, phase)
    await failInterruptedJoin(key, requestId)
    expect(await getThreadReply(key, requestId)).toMatchObject({ invocationStatus: 'failed' })
    expect(await send(requestId)).toMatchObject({ replayed: true, invoke: true })
    expect(await send(requestId)).toMatchObject({ replayed: true, invoke: false })
    await finishThreadInvocation(key, requestId, 'delivered')
    await expect(failInterruptedJoin(key, requestId)).rejects.toThrow()
    expect(await getThreadReply(key, requestId)).toMatchObject({ invocationStatus: 'delivered' })

    const next = crypto.randomUUID()
    await send(next, true)
    await expect(failInterruptedJoin(key, next)).rejects.toThrow()
    expect(await getThreadReply(key, next)).toMatchObject({ invocationStatus: 'pending' })
  })

  it('keeps an uncertain claim through resubmission and accepts a late receipt', async () => {
    const requestId = crypto.randomUUID()
    const send = () => addThreadReply({
      ...key, userId: WEST, text: 'Check once', taggedUserIds: [], invokeAgent: true, requestId,
    })
    await send()
    await finishThreadInvocation(key, requestId, 'uncertain')
    await finishThreadInvocation(key, requestId, 'failed')
    expect(await send()).toMatchObject({ invocationStatus: 'uncertain', invoke: false })
    await finishThreadInvocation(key, requestId, 'delivered')
    expect(await send()).toMatchObject({ invocationStatus: 'delivered', invoke: false })
  })

  it('persists a queue handle only for its author and retains canceled text in later context', async () => {
    const id = crypto.randomUUID()
    const child = crypto.randomUUID()
    const send = () => addThreadReply({
      ...key, userId: WEST, text: 'Keep the discussion', taggedUserIds: [], invokeAgent: true, followUp: true,
      requestId: id,
    })
    await send()
    await bindThreadChild(key, child)
    const uuid = (await getThreadReply(key, id))!.deliveryUuid!
    expect(uuid).toBeTruthy()
    await finishThreadInvocation(key, id, 'delivered', uuid)
    expect((await threadReplyPage(key, undefined, 50, { viewerId: WEST })).replies[0].queuedUuid).toBe(uuid)
    expect((await threadReplyPage(key, undefined, 50, { viewerId: GRAHAM })).replies[0].queuedUuid).toBeUndefined()
    expect(await findQueuedReply(AGENT, SESSION, child, uuid, GRAHAM)).toBeNull()
    expect(await findQueuedReply(AGENT, SESSION, 'other', uuid, WEST)).toBeNull()
    expect(await findQueuedReply(AGENT, 'other', child, uuid, WEST)).toBeNull()
    expect(await findQueuedReply(AGENT, SESSION, child, uuid, WEST)).toMatchObject({ discussionId: key.discussionId })
    await settleQueuedReply(key, uuid, true)
    expect(await send()).toMatchObject({ invocationStatus: 'cancelled', invoke: false })
    expect((await threadReplyPage(key, undefined, 50, { viewerId: WEST })).replies[0].queuedUuid).toBeUndefined()
    expect((await threadReplyPage(key, undefined, 10, { through: id })).replies[0]).toMatchObject({
      id, invocationStatus: 'cancelled', text: 'Keep the discussion',
    })
  })
})
