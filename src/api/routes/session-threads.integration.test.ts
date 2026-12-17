import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { appendMentions } from '@shared/lib/utils/mentions'
import { randomUUID } from 'node:crypto'
import { persistedSettingsSchema } from '@shared/lib/config/settings-schema'
import { AgentLocks } from '@shared/lib/agent-actor/agent-locks'
import { sessionLifecycleKey } from '@shared/lib/services/side-chat-lifecycle'
import { backgroundSettled } from '@shared/lib/background'

/**
 * Replying in a thread: who may, which message it hangs off, and who each
 * reply tells. Stub the agent's transcript and live stream. Keep the real
 * lifecycle locks, access checks and database.
 */

const invokeAgent = vi.fn(async (): Promise<'failed' | 'delivered' | 'pending' | 'uncertain'> => 'delivered')
let agentName = 'Scout'
const threadMetadata: import('@shared/lib/types/agent').SessionMetadataMap = {}
const metadata = vi.fn(async (id: string): Promise<import('@shared/lib/types/agent').SessionMetadata | null> => id === sessionId ? { model: 'first' } : threadMetadata[id] ?? null)
const locks = new AgentLocks()
const broadcastEvent = vi.fn(async () => {})
const knownSessions = new Set<string>()
const matchThreadSources = vi.fn(async (_session: string, ids: string[]) => ids)
const sourceEntry = vi.fn(async () => ({ type: 'user', uuid: parentUuid, timestamp: '2026-01-02T03:04:05.000Z', message: { content: 'Original question' } }))
// The real ResolveAgent and access checks run; only the agent they hand the
// route is a stand-in, with sessions that exist on paper and a stream to spy on.
vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>()
  return {
    ...actual,
    getResolvedAgent: () => ({
      slug: agentSlug, name: agentName, locks,
      live: async () => ({ activeSessionIds: [], awaitingSessionIds: Object.keys(threadMetadata) }),
      sessions: { metadata, readMetadata: async () => threadMetadata, isKnown: async (sessionId: string) => knownSessions.has(sessionId) },
      messages: {
        broadcastEvent,
        findLastEntry: sourceEntry,
        matchThreadSources,
      },
    }),
  }
})

const triggerThreadReply = vi.fn(async () => {})
vi.mock('@shared/lib/notifications/notification-manager', () => ({
  notificationManager: { triggerThreadReply },
}))

let directory: string
let db: typeof import('@shared/lib/db')
let authModule: typeof import('@shared/lib/auth')
let app: Hono

const agentSlug = '0123456789'
const sessionId = 'session-1'
const parentUuid = randomUUID()
const people: Record<string, { id: string; token: string }> = {}

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-threads-'))
  fs.mkdirSync(path.join(directory, 'agents', agentSlug), { recursive: true })
  fs.writeFileSync(
    path.join(directory, 'settings.json'),
    JSON.stringify(persistedSettingsSchema.parse({ auth: { signupMode: 'open', requireAdminApproval: false } })),
  )
  vi.stubEnv('SUPERAGENT_DATA_DIR', directory)
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('AUTH_PROVIDERS_JSON', '[]')
  vi.stubEnv('BETTER_AUTH_SECRET', 'thread-test-secret-0123456789abcdef0123456789abcdef')
  db = await import('@shared/lib/db')
  await db.openDatabase()
  authModule = await import('@shared/lib/auth')
  const { Authenticated, ResolveAgent } = await import('../middleware/auth')
  const { createSessionThreadRoutes } = await import('./session-threads')
  const threads = createSessionThreadRoutes(invokeAgent)
  app = new Hono()
  app.use('/api/agents/*', Authenticated())
  app.use('/api/agents/:id/*', ResolveAgent())
  app.route('/api/agents/:id/sessions/:sessionId/threads', threads)
  // `admin` signs up first and so becomes the instance admin; the rest are plain users.
  for (const name of ['admin', 'west', 'graham', 'iddo', 'viewer', 'outsider', 'leaver']) {
    const result = await (
      await authModule.getAuth()
    ).api.signUpEmail({ body: { name, email: `${name}@example.test`, password: 'ThreadTesting123!' } })
    people[name] = { id: result.user.id, token: result.token! }
  }
  const { agentAcl, agents, messageAuthor } = await import('@shared/lib/db/schema')
  await db.db.insert(agents).values({ slug: agentSlug, name: agentSlug, createdAt: new Date(0), runtime: 'local' })
  await db.db.insert(agentAcl).values(
    (['west', 'graham', 'iddo', 'viewer'] as const).map((name, index) => ({
      id: randomUUID(),
      userId: people[name].id,
      agentSlug,
      role: name === 'viewer' ? ('viewer' as const) : name === 'west' ? ('owner' as const) : ('user' as const),
      createdAt: new Date(index * 1000),
    })),
  )
  // West wrote the untagged message that the thread hangs off.
  await db.db.insert(messageAuthor).values({ id: parentUuid, sessionId, agentSlug, userId: people.west.id })
  knownSessions.add(sessionId)
})

afterAll(async () => {
  authModule.resetAuth()
  await db.closeDatabase()
  vi.unstubAllEnvs()
  fs.rmSync(directory, { recursive: true, force: true })
})

beforeEach(() => {
  triggerThreadReply.mockClear()
  broadcastEvent.mockClear()
})

function reply(
  name: string,
  body: { text: string; taggedUserIds?: string[]; invokeAgent?: boolean; requestId?: string; anchorMessageUuid?: string },
  parent = parentUuid,
  session = sessionId,
) {
  return app.request(`/api/agents/${agentSlug}/sessions/${session}/threads/${parent}/replies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${people[name].token}` },
    body: JSON.stringify({ requestId: randomUUID(), anchorMessageUuid: parent, ...body }),
  })
}

function get(name: string, resource = '', session = sessionId) {
  return app.request(`/api/agents/${agentSlug}/sessions/${session}/threads${resource}`, {
    headers: { authorization: `Bearer ${people[name].token}` },
  })
}

function recipients(): string[] {
  return triggerThreadReply.mock.calls
    .flatMap((call) => (call as unknown as [{ recipientUserIds: string[] }])[0].recipientUserIds)
    .sort()
}

describe('replying in a thread', () => {
  it('tells the author and ignores recipient IDs supplied by the replier', async () => {
    const response = await reply('graham', {
      text: 'On it',
      taggedUserIds: [people.graham.id, people.outsider.id, people.iddo.id],
    })
    expect(response.status).toBe(201)
    await backgroundSettled()
    expect(recipients()).toEqual([people.west.id])
    expect(broadcastEvent).toHaveBeenCalledWith(sessionId, {
      type: 'thread_replies_updated',
      userId: people.graham.id,
      discussionId: parentUuid,
    })
  })

  it('follows the thread for everyone who replies, without tagging anyone again', async () => {
    await reply('iddo', { text: 'Joining in' })
    await backgroundSettled()
    expect(recipients()).toEqual([people.west.id, people.graham.id].sort())

    triggerThreadReply.mockClear()
    await reply('west', { text: 'Thanks both' })
    await backgroundSettled()
    expect(recipients()).toEqual([people.graham.id, people.iddo.id].sort())
  })

  it('lists the replies and the session threads for anyone who can open the agent', async () => {
    const thread = await get('viewer', `/${parentUuid}`)
    expect(thread.status).toBe(200)
    const { replies } = (await thread.json()) as { replies: Array<{ text: string; sender: { name: string } }> }
    expect(replies.map((r) => [r.sender.name, r.text])).toEqual([
      ['graham', 'On it'],
      ['iddo', 'Joining in'],
      ['west', 'Thanks both'],
    ])

    const summaries = await get('viewer')
    const { threads } = (await summaries.json()) as {
      threads: Array<{ discussionId: string; replyCount: number }>
    }
    expect(threads).toEqual([expect.objectContaining({ discussionId: parentUuid, replyCount: 3 })])
  })

  it('resolves an authorized source outside the loaded page without exposing hidden entries', async () => {
    const source = '/' + parentUuid + '/source'
    expect((await get('outsider', source)).status).toBe(403)
    expect((await get('viewer', '/unknown/source')).status).toBe(404)
    expect(await (await get('viewer', source)).json()).toEqual({ message: expect.objectContaining({
      id: parentUuid, type: 'user', sender: expect.objectContaining({ id: people.west.id }),
      createdAt: '2026-01-02T03:04:05.000Z', content: { text: 'Original question' },
    }) })
    sourceEntry.mockImplementationOnce(async () => ({
      type: 'user', uuid: parentUuid, timestamp: '2026-01-02T03:04:05.000Z',
      isMeta: true, message: { content: 'hidden' },
    }))
    expect((await get('viewer', source)).status).toBe(404)
  })

  it('marks only the signed-in viewer read through a reply in this thread', async () => {
    const read = (name: string, throughReplyId: string) => app.request(
      `/api/agents/${agentSlug}/sessions/${sessionId}/threads/${parentUuid}/read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${people[name].token}` },
        body: JSON.stringify({ throughReplyId }),
      },
    )
    const { replies } = await (await get('viewer', `/${parentUuid}`)).json() as { replies: Array<{ id: string }> }
    const { notifications } = await import('@shared/lib/db/schema')
    const { createNotification, markSessionNotificationsRead } = await import('@shared/lib/services/notification-service')
    for (const { id } of replies) {
      await createNotification({
        type: 'session_mention', agentSlug, sessionId, messageUuid: id,
        title: 'New reply', body: '', recipientUserId: people.viewer.id,
        threadTarget: { kind: 'teammate', discussionId: parentUuid },
      })
    }
    // Opening the main session alone must leave the thread's inbox rows alone.
    expect(await markSessionNotificationsRead(sessionId, people.viewer.id)).toBe(0)
    expect((await read('outsider', replies[1].id)).status).toBe(403)
    expect((await read('viewer', randomUUID())).status).toBe(404)
    expect((await read('viewer', replies[1].id)).status).toBe(200)
    const rows = await db.db.select().from(notifications)
    expect(rows.filter(row => !row.isRead).map(row => row.messageUuid)).toEqual([replies[2].id])
    expect(await (await get('viewer')).json()).toMatchObject({ threads: [{ unreadCount: 1 }] })
    expect(await (await get('graham')).json()).toMatchObject({ threads: [{ unreadCount: 2 }] })
  })

  it('refuses viewers, outsiders, unknown messages and empty replies', async () => {
    const incomplete = await app.request(`/api/agents/${agentSlug}/sessions/${sessionId}/threads/${parentUuid}/replies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${people.graham.token}` },
      body: JSON.stringify({ text: 'No anchor or retry identity' }),
    })
    expect(incomplete.status).toBe(400)
    const outside = appendMentions('@outside check this', [{ kind: 'user', id: people.outsider.id, name: 'outside' }])
    expect((await reply('graham', { text: outside })).status).toBe(400)
    expect((await reply('viewer', { text: 'hi' })).status).toBe(403)
    expect((await reply('outsider', { text: 'hi' })).status).toBe(403)
    expect((await get('outsider')).status).toBe(403)
    // A thread hangs off a message a person wrote in this session.
    expect((await reply('graham', { text: 'hi' }, randomUUID())).status).toBe(404)
    expect((await reply('graham', { text: 'hi' }, parentUuid, 'other-session')).status).toBe(404)
    expect((await reply('graham', { text: '   ' })).status).toBe(400)
    expect(triggerThreadReply).not.toHaveBeenCalled()
  })

  it('rechecks existence under the deletion guard before accepting a reply', async () => {
    const key = sessionLifecycleKey(sessionId)
    const token = await locks.acquire(key)
    const blocked = vi.spyOn(locks, 'acquire')
    try {
      const pending = reply('graham', { text: 'too late' })
      await vi.waitFor(() => expect(blocked).toHaveBeenCalledWith(key))
      knownSessions.delete(sessionId)
      locks.release(key, token)
      expect((await pending).status).toBe(404)
      expect(triggerThreadReply).not.toHaveBeenCalled()
    } finally {
      blocked.mockRestore()
      locks.release(key, token)
      knownSessions.add(sessionId)
    }
  })

  it('accepts and broadcasts once even when looking up participants fails', async () => {
    const service = await import('@shared/lib/session-threads/thread-service')
    const reporting = await import('@shared/lib/error-reporting')
    const capture = vi.spyOn(reporting, 'captureException')
    const error = new Error('lookup failed')
    const lookup = vi.spyOn(service, 'listThreadParticipants').mockRejectedValueOnce(error)
    try {
      expect((await reply('graham', { text: 'sent once' })).status).toBe(201)
      await backgroundSettled()
      expect(broadcastEvent).toHaveBeenCalledTimes(1)
      expect(triggerThreadReply).not.toHaveBeenCalled()
      expect(capture).toHaveBeenCalledWith(error, expect.objectContaining({ tags: expect.objectContaining({ operation: 'notify-reply' }) }))
      const page = await (await get('viewer', `/${parentUuid}`)).json() as { replies: Array<{ text: string }> }
      expect(page.replies.filter(r => r.text === 'sent once')).toHaveLength(1)
    } finally {
      lookup.mockRestore()
      capture.mockRestore()
    }
  })

  it('returns before notification delivery and reports a late failure', async () => {
    const reporting = await import('@shared/lib/error-reporting')
    const capture = vi.spyOn(reporting, 'captureException')
    const delivery = Promise.withResolvers<void>()
    const error = new Error('recipient unavailable')
    triggerThreadReply.mockImplementationOnce(() => delivery.promise)
    try {
      expect((await reply('graham', { text: 'no waiting' })).status).toBe(201)
      await vi.waitFor(() => expect(triggerThreadReply).toHaveBeenCalledTimes(1))
      delivery.reject(error)
      await backgroundSettled()
      expect(capture).toHaveBeenCalledWith(error, expect.anything())
    } finally {
      delivery.resolve()
      capture.mockRestore()
    }
  })

  it('drops queued notifications when deletion wins the next turn after insertion', async () => {
    const { deleteSessionThreads, threadReplyPage } = await import('@shared/lib/session-threads/thread-service')
    const { messageAuthor } = await import('@shared/lib/db/schema')
    const tempSession = 'deleted'
    const parent = randomUUID()
    const key = sessionLifecycleKey(tempSession)
    knownSessions.add(tempSession)
    await db.db.insert(messageAuthor).values({ id: parent, sessionId: tempSession, agentSlug, userId: people.west.id })
    const removing = Promise.withResolvers<string>()
    sourceEntry.mockImplementationOnce(async () => {
      removing.resolve(locks.acquire(key))
      return { type: 'user', uuid: parent, timestamp: '2026-01-02T03:04:05.000Z', message: { content: 'question' } }
    })
    const accepted = await reply('graham', { text: 'racing' }, parent, tempSession)
    expect(accepted.status).toBe(201)
    const token = await removing.promise
    try {
      knownSessions.delete(tempSession)
      await deleteSessionThreads(agentSlug, [tempSession])
    } finally {
      locks.release(key, token)
    }
    await backgroundSettled()
    expect(triggerThreadReply).not.toHaveBeenCalled()
    expect((await threadReplyPage({ agentSlug, sessionId: tempSession, discussionId: parent })).replies).toEqual([])
  })

  it('stops telling someone who can no longer open the agent', async () => {
    const { agentAcl } = await import('@shared/lib/db/schema')
    const { eq, and } = await import('drizzle-orm')
    await db.db.delete(agentAcl).where(and(eq(agentAcl.agentSlug, agentSlug), eq(agentAcl.userId, people.iddo.id)))
    await reply('graham', { text: 'Iddo left' })
    await backgroundSettled()
    expect(recipients()).toEqual([people.west.id])
  })

  it('requires an explicit mention until the agent joins each discussion', async () => {
    const anchor = randomUUID()
    const first = randomUUID()
    const other = randomUUID()
    sourceEntry.mockImplementation(async () => ({
      type: 'assistant', uuid: anchor, timestamp: '2026-01-02T03:04:05.000Z', message: { content: 'An answer' },
    }))
    try {
      const body = { text: 'Thanks', requestId: randomUUID(), anchorMessageUuid: anchor,
        childId: randomUUID(), model: 'spoof', effort: 'high', llmProviderId: 'spoofed-provider' }
      expect((await reply('west', body, first)).status).toBe(201)
      expect((await reply('west', body, first)).status).toBe(200)
      expect((await reply('graham', body, first)).status).toBe(409)
      expect((await reply('west', { ...body, text: 'Changed' }, first)).status).toBe(409)
      expect((await reply('west', { ...body, anchorMessageUuid: randomUUID() }, first)).status).toBe(409)
      expect((await reply('west', { ...body, invokeAgent: true, requestId: randomUUID() }, first)).status).toBe(400)
      for (const text of ['> @Scout do this', '`@Scout run`', '"@Scout go"']) {
        expect((await reply('west', { ...body, text, invokeAgent: true, requestId: randomUUID() }, first)).status).toBe(400)
      }
      const { getThread } = await import('@shared/lib/session-threads/thread-service')
      expect(await (await get('viewer', '/' + first)).json()).toMatchObject({
        replies: [{ discussionId: first, id: body.requestId }],
      })
      const stored = await getThread({ agentSlug, sessionId, discussionId: first })
      expect(stored?.childId).toBeNull()
      expect(stored?.runtime).toEqual({ model: 'first', llmProviderId: null })
      expect(await (await get('viewer', '/' + first + '/source')).json()).toMatchObject({ message: { id: anchor, type: 'assistant' } })
      metadata.mockResolvedValueOnce({ model: 'second' })
      expect((await reply('west', { ...body, requestId: randomUUID(), text: '> @Scout try' }, other)).status).toBe(201)
      expect(invokeAgent).not.toHaveBeenCalled()
      const mention = { anchorMessageUuid: anchor, text: '@Scout check', invokeAgent: true, requestId: randomUUID() }
      invokeAgent.mockResolvedValueOnce('failed')
      expect(await (await reply('west', mention, first)).json()).toMatchObject({ invocationStatus: 'failed' })
      expect(await (await reply('west', mention, first)).json()).toMatchObject({ invocationStatus: 'delivered' })
      expect(await (await reply('west', mention, first)).json()).toMatchObject({ invocationStatus: 'delivered' })
      expect(invokeAgent).toHaveBeenCalledTimes(2)
      const index = await (await get('viewer')).json()
      expect(index).toEqual({ threads: expect.arrayContaining([
        expect.objectContaining({ discussionId: first, anchorMessageUuid: anchor, model: 'first', replyCount: 2 }),
        expect.objectContaining({ discussionId: other, anchorMessageUuid: anchor, model: 'second', replyCount: 1 }),
      ]) })
      const uncertain = { ...mention, requestId: randomUUID() }
      invokeAgent.mockRejectedValueOnce(new Error('lost acknowledgment')).mockResolvedValueOnce('uncertain')
      expect(await (await reply('west', uncertain, first)).json()).toMatchObject({ invocationStatus: 'uncertain' })
      agentName = 'Rover'
      try {
        expect((await reply('west', { ...uncertain, requestId: randomUUID() }, first)).status).toBe(400)
        expect((await reply('graham', uncertain, first)).status).toBe(400)
        expect(await (await reply('west', uncertain, first)).json()).toMatchObject({ invocationStatus: 'uncertain' })
      } finally {
        agentName = 'Scout'
      }
      expect(invokeAgent).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), uncertain.requestId, 'check')
      expect(await (await reply('west', uncertain, first)).json()).toMatchObject({ invocationStatus: 'delivered' })
      expect(await (await reply('west', uncertain, first)).json()).toMatchObject({ invocationStatus: 'delivered' })
      expect(invokeAgent).toHaveBeenCalledTimes(5)

      const { bindThreadChild } = await import('@shared/lib/session-threads/thread-service')
      await bindThreadChild({ agentSlug, sessionId, discussionId: first }, randomUUID())
      // A lost response from before the agent joined must stay a silent replay.
      expect((await reply('west', body, first)).status).toBe(200)
      const plain = { anchorMessageUuid: anchor, text: 'Continue', requestId: randomUUID() }
      expect(await (await reply('graham', plain, first)).json()).toMatchObject({ invocationStatus: 'delivered' })
      expect((await reply('graham', plain, first)).status).toBe(200)
      expect((await reply('graham', { ...plain, requestId: randomUUID() }, other)).status).toBe(201)
      expect(invokeAgent).toHaveBeenCalledTimes(6)
      await backgroundSettled()
      triggerThreadReply.mockClear()
      const tagged = [{ kind: 'user' as const, id: people.viewer.id, name: 'viewer' }]
      const aside = appendMentions('@viewer thoughts about @Scout?', tagged, { silent: true })
      expect((await reply('west', { anchorMessageUuid: anchor, text: aside, requestId: randomUUID() }, first)).status).toBe(201)
      await backgroundSettled()
      expect(recipients()).toContain(people.viewer.id)
      expect(invokeAgent).toHaveBeenCalledTimes(6)
      const normal = appendMentions('Please check with @viewer', tagged)
      expect(await (await reply('west', { anchorMessageUuid: anchor, text: normal, requestId: randomUUID() }, first)).json()).toMatchObject({ invocationStatus: 'delivered' })
      expect(invokeAgent).toHaveBeenCalledTimes(7)
      await backgroundSettled()
    } finally {
      sourceEntry.mockReset()
      metadata.mockReset()
    }
  })

  it.each(['delivered', 'failed', 'pending'] as const)('queues a plain follow-up behind the first join (%s)', async (result) => {
    const anchor = randomUUID()
    const discussion = randomUUID()
    const key = { agentSlug, sessionId, discussionId: discussion }
    const { bindThreadChild, threadReplyPage } = await import('@shared/lib/session-threads/thread-service')
    const first = { requestId: randomUUID(), text: '@Scout confirm', invokeAgent: true, anchorMessageUuid: anchor }
    const follow = { requestId: randomUUID(), text: 'My addition', anchorMessageUuid: anchor }
    const held = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    sourceEntry.mockImplementation(async () => ({
      type: 'assistant', uuid: anchor, timestamp: '2026-01-02T03:04:05.000Z', message: { content: 'An answer' },
    }))
    invokeAgent.mockClear().mockImplementationOnce(async () => {
      entered.resolve()
      await held.promise
      if (result === 'delivered') await bindThreadChild(key, randomUUID())
      return result
    })
    const initial = reply('west', first, discussion)
    try {
      await entered.promise
      const second = reply('graham', follow, discussion)
      await vi.waitFor(async () => {
        const rows = (await threadReplyPage(key)).replies
        expect(rows[0]).toMatchObject({ followUp: false })
        expect(rows[1]).toMatchObject({ text: follow.text, followUp: true, invocationStatus: 'pending', sender: { id: people.graham.id } })
      })
      const aside = appendMentions('@viewer FYI', [{ kind: 'user', id: people.viewer.id, name: 'viewer' }], { silent: true })
      const muted = await reply('west', { requestId: randomUUID(), text: aside, anchorMessageUuid: anchor }, discussion)
      expect(await muted.json()).not.toHaveProperty('invocationStatus')
      expect(invokeAgent).toHaveBeenCalledTimes(1)
      held.resolve()
      expect(await (await initial).json()).toMatchObject({ invocationStatus: result })
      const status = result === 'delivered' ? 'delivered' : 'failed'
      expect(await (await second).json()).toMatchObject({ invocationStatus: status })
      expect(invokeAgent).toHaveBeenCalledTimes(result === 'delivered' ? 2 : 1)
      if (result === 'delivered') {
        expect(invokeAgent).toHaveBeenLastCalledWith(expect.anything(), key, follow.requestId, 'dispatch')
      }
      expect((await threadReplyPage(key)).replies).toHaveLength(3)
    } finally {
      held.resolve()
      await initial
      await backgroundSettled()
      sourceEntry.mockReset()
    }
  })

  it('searches only distinct anchors belonging to a readable session', async () => {
    expect((await get('outsider', '/page?search=question')).status).toBe(403)
    expect((await get('west', '/page?search=')).status).toBe(400)
    expect(matchThreadSources).not.toHaveBeenCalled()
    const response = await get('viewer', '/page?search=question')
    expect(response.status).toBe(200)
    const { chats } = await response.json()
    expect(chats.some((row: { anchorMessageUuid: string }) => row.anchorMessageUuid === parentUuid)).toBe(true)
    const ids = matchThreadSources.mock.calls.at(-1)![1]
    expect(ids).toEqual([...new Set(ids)])
    expect(matchThreadSources).toHaveBeenCalledWith(sessionId, ids, 'question')
  })

  it('recovers only the original writer’s exact upload receipt after the path changes', async () => {
    const requestId = randomUUID()
    const text = 'Report attached\n\n[Attached files:]\n- /old/report.txt'
    const retry = { requestId, text: text.replace('/old', '/new') }
    const recoverRequest = true
    const discussion = randomUUID()
    const post = (who: string, body: { text: string; requestId: string; recoverRequest?: boolean }) => reply(who, { ...body, anchorMessageUuid: parentUuid }, discussion)
    expect((await post('west', { text, requestId })).status).toBe(201)
    expect((await post('west', retry)).status).toBe(409)
    expect((await post('graham', { ...retry, recoverRequest })).status).toBe(409)
    expect((await post('west', { ...retry, recoverRequest })).status).toBe(200)
    const page = await (await get('west', '/' + discussion)).json()
    expect(page.replies).toMatchObject([{ text, id: requestId }])
  })
})

it('pages complete threads once, including status when only the source matches', async () => {
  const { addThreadReply, bindThreadChild } = await import('@shared/lib/session-threads/thread-service')
  const isolated = randomUUID()
  knownSessions.add(isolated)
  const anchorMessageUuid = randomUUID()
  const childId = randomUUID()
  const first = randomUUID()
  for (let i = 0; i < 51; ++i) {
    const key = { agentSlug, sessionId: isolated, discussionId: i === 0 ? first : randomUUID() }
    await addThreadReply({ ...key, requestId: randomUUID(), anchorMessageUuid, userId: people.west.id, text: 'Thanks', taggedUserIds: [] })
    if (!i) await bindThreadChild(key, childId)
  }
  threadMetadata[childId] = {
    name: 'Renamed thread',
    sideChat: { parentSessionId: isolated, discussionId: first, anchorMessageUuid, pending: false },
    sideChatActivity: { lastActivity: '2099-01-01T00:00:00.000Z', lastMessageUuid: randomUUID(), replyCount: 2, preview: 'Ready' },
  }
  const list = async (query: string) => (await get('viewer', '/page' + query, isolated)).json()
  const badges = await (await get('viewer', '', isolated)).json()
  expect(badges.threads).toHaveLength(51)
  expect(badges.threads.find((t: { discussionId: string }) => t.discussionId === first)).toMatchObject({
    childId, name: 'Renamed thread', replyCount: 3, unreadCount: 3, agentUnreadCount: 2,
    lastAgentMessageUuid: threadMetadata[childId].sideChatActivity!.lastMessageUuid,
  })
  const page = await list('')
  expect(page.chats).toHaveLength(50)
  expect(page.chats[0]).toMatchObject({ id: first, name: 'Renamed thread', isAwaitingInput: true, replyCount: 3, preview: 'Ready' })
  const tail = await list('?cursor=' + page.nextCursor)
  expect(tail.chats).toHaveLength(1)
  expect(tail.nextCursor).toBeNull()
  expect(new Set([...page.chats, ...tail.chats].map((row: { id: string }) => row.id)).size).toBe(51)
  expect((await list('?search=question')).chats[0]).toEqual(page.chats[0])
  expect((await list('?search=thanks')).chats[0]).toEqual(page.chats[0])
})

it('accepts only the visible agent cursor for this viewer, source and bound child', async () => {
  const { addThreadReply, bindThreadChild } = await import('@shared/lib/session-threads/thread-service')
  const parent = randomUUID()
  const discussionId = randomUUID()
  const childId = randomUUID()
  const anchorMessageUuid = randomUUID()
  const key = { agentSlug, sessionId: parent, discussionId }
  knownSessions.add(parent)
  await addThreadReply({ ...key, requestId: randomUUID(), anchorMessageUuid, userId: people.west.id, text: 'Hello', taggedUserIds: [] })
  await bindThreadChild(key, childId)
  const sideChat = { parentSessionId: parent, discussionId, anchorMessageUuid, pending: false }
  const activity = { lastActivity: new Date().toISOString(), lastMessageUuid: randomUUID(), replyCount: 2, preview: 'Ready' }
  threadMetadata[childId] = { sideChat, sideChatActivity: activity }
  const receipt = { throughAgentMessageUuid: activity.lastMessageUuid }
  const mark = (body: object, name = 'viewer') => app.request(
    `/api/agents/${agentSlug}/sessions/${parent}/threads/${discussionId}/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${people[name].token}` },
      body: JSON.stringify(body),
    })
  const badges = async (name: string) => (await (await get(name, '', parent)).json()).threads[0]
  expect((await mark(receipt, 'outsider')).status).toBe(403)
  expect((await mark({ ...receipt, count: 100 })).status).toBe(400)
  expect((await mark({ ...receipt, throughReplyId: randomUUID() })).status).toBe(400)
  sideChat.pending = true
  expect((await mark(receipt)).status).toBe(404)
  sideChat.pending = false
  sideChat.discussionId = randomUUID()
  expect((await mark(receipt)).status).toBe(404)
  sideChat.discussionId = discussionId
  expect((await mark(receipt)).status).toBe(200)
  expect(await badges('viewer')).toMatchObject({ unreadCount: 1, agentUnreadCount: 0 })
  expect(await badges('west')).toMatchObject({ unreadCount: 2, agentUnreadCount: 2 })
  activity.lastMessageUuid = randomUUID()
  activity.replyCount++
  expect((await mark(receipt)).status).toBe(409)
  expect(await badges('viewer')).toMatchObject({ unreadCount: 2, agentUnreadCount: 1 })
  const page = await (await get('viewer', '/page', parent)).json()
  expect(page.chats[0]).toMatchObject({ unreadCount: 2 })
})

it('checks a stored receipt after a tagged member loses access without authorizing another send', async () => {
  const { agentAcl } = await import('@shared/lib/db/schema')
  const { eq } = await import('drizzle-orm')
  const discussion = randomUUID()
  const body = {
    requestId: randomUUID(), anchorMessageUuid: parentUuid, invokeAgent: true,
    text: appendMentions('@Scout check with @viewer', [{ kind: 'user', id: people.viewer.id, name: 'viewer' }]),
  }
  invokeAgent.mockResolvedValueOnce('uncertain')
  expect(await (await reply('west', body, discussion)).json()).toMatchObject({ invocationStatus: 'uncertain' })
  await backgroundSettled()
  const removed = await db.db.delete(agentAcl).where(eq(agentAcl.userId, people.viewer.id)).returning()
  try {
    invokeAgent.mockClear()
    triggerThreadReply.mockClear()
    const check = { ...body, checkOnly: true }
    expect((await reply('graham', check, discussion)).ok).toBe(false)
    expect((await reply('west', { ...body, requestId: randomUUID() }, discussion)).status).toBe(400)
    expect((await reply('west', { ...check, requestId: randomUUID() }, discussion)).ok).toBe(false)
    expect((await reply('west', check, discussion)).status).toBe(200)
    expect(invokeAgent).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), body.requestId, 'check')
    await backgroundSettled()
    expect(triggerThreadReply).not.toHaveBeenCalled()
  } finally {
    await db.db.insert(agentAcl).values(removed)
  }
})
