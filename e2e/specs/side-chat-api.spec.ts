import { mockRecorder } from '../helpers/mock-recorder'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { z } from 'zod'
import {
  createAgent,
  createSession,
  deleteAgentViaApi,
  listSessions,
  uniqueName,
  waitForSessionIdle,
} from '../helpers/agents'

test.skip(process.env.E2E_MOCK !== 'true', 'Requires the isolated side chat host')

const messages = z.array(z.object({ id: z.string(), type: z.string() }))
test('concurrent siblings, a retried send, scoped history and parent deletion', async ({ request }, testInfo) => {
  const agent = await createAgent(request, uniqueName(testInfo, 'Side chats'))
  const sessions = '/api/agents/' + agent.slug + '/sessions'
  try {
    const parent = await createSession(request, agent, 'Summarize our pilot plan.')
    await waitForSessionIdle(request, agent, parent)
    const path = sessions + '/' + parent.id
    const readParent = async () => messages.parse(await (await request.get(path + '/messages')).json())
    const original = await readParent()
    const anchorMessageUuid = original.find((m) => m.type === 'assistant')?.id
    expect(anchorMessageUuid).toBeTruthy()
    const summaries = async () => {
      const response = await request.get(path + '/threads')
      expect(response.ok()).toBeTruthy()
      return (await response.json()).threads as { discussionId: string; childId?: string; name?: string; agentUnreadCount?: number }[]
    }
    const send = async (discussionId: string, text: string, invokeAgent = false, requestId: string = randomUUID()) => {
      const response = await request.post(path + '/threads/' + discussionId + '/replies', {
        data: { anchorMessageUuid, requestId, text, invokeAgent },
      })
      expect(response.ok(), await response.text()).toBeTruthy()
      return response.json()
    }
    const one = randomUUID(),
      two = randomUUID()
    await send(one, 'The baseline is 52.')
    await send(one, '> @' + agent.name + ' please')
    const initial = await summaries()
    expect(initial).toMatchObject([{ discussionId: one }])
    expect(initial[0].childId).toBeUndefined()
    const requestId = randomUUID()
    const first = () => send(one, '@' + agent.name + ' What should we measure?', true, requestId)
    const [a, b, retry] = await Promise.all([
      first(),
      send(two, '@' + agent.name + ' Who is responsible?', true),
      first(),
    ])
    expect(a.id).toBe(retry.id)
    expect(b.invocationStatus).toBe('delivered')
    expect([a.invocationStatus, retry.invocationStatus]).toContain('delivered')
    const chats = await summaries()
    expect(chats).toHaveLength(2)
    const id = chats.find(row => row.discussionId === one)!.childId!
    const sibling = chats.find(row => row.discussionId === two)!.childId!
    expect(id).toBeTruthy()
    expect(sibling).toBeTruthy()
    const chat = sessions + '/' + id
    const readChild = async () => (await (await request.get(chat + '/messages')).json()).messages
    await expect.poll(async () => (await readChild()).length).toBe(2)
    expect((await readChild())[0].content.text).toContain('The baseline is 52.')
    expect(await (await request.get(sessions + '/' + sibling + '/messages')).text()).not.toContain('The baseline is 52.')
    // A gated input route must reach the same validator as a main-session decision.
    expect((await request.post(sessions + '/' + id + '/answer-question', { data: {} })).status()).toBe(400)
    expect((await request.post(sessions + '/' + id + '/typing', { data: {} })).status()).toBe(404)
    const cutoff = (await readChild())[1].id
    const sideChatReference = { version: 2, discussionId: one }
    const seen = (throughAgentMessageUuid: string) => request.post(path + '/threads/' + one + '/read', { data: { throughAgentMessageUuid } })
    await expect.poll(async () => (await seen(cutoff)).status()).toBe(200)
    for (const suffix of ['/raw-log', '/usage', '/side-chats', '/threads']) {
      expect((await request.get(sessions + '/' + id + suffix, { timeout: 5000 })).status()).toBe(404)
    }
    const followUp = randomUUID()
    const answer = await send(one, 'Any other metrics?', false, followUp)
    expect(answer.invocationStatus).toBe('delivered')
    expect((await send(one, 'Any other metrics?', false, followUp)).id).toBe(answer.id)
    await expect.poll(async () => (await readChild()).length).toBe(4)
    const last = (await readChild())[3].id
    await expect.poll(async () => (await seen(last)).status()).toBe(200)
    expect((await seen(cutoff)).status()).toBe(409)
    expect((await summaries()).find(thread => thread.discussionId === one)?.agentUnreadCount).toBe(0)
    // A direct rename would bypass the parent check and drawer invalidation.
    const rename = { data: { name: 'Metrics' } }
    expect((await request.patch(chat, rename)).status()).toBe(404)
    expect((await request.patch(path + '/side-chats/' + id, rename)).ok()).toBeTruthy()
    const list = await summaries()
    expect(list).toHaveLength(2)
    expect(list).toContainEqual(expect.objectContaining({ discussionId: one, childId: id, name: 'Metrics' }))
    expect((await request.post(sessions + '/' + id + '/interrupt', { data: {} })).ok()).toBeTruthy()
    expect(await readParent()).toEqual(original)
    expect((await listSessions(request, agent)).map((s) => s.id)).toEqual([parent.id])
    const share = (reference: typeof sideChatReference) =>
      request.post(path + '/messages', {
        data: { content: 'Consider this finding.', sideChatReference: reference },
      })
    expect((await share({ ...sideChatReference, discussionId: randomUUID() })).status()).toBe(409)
    expect(await readParent()).toEqual(original)
    expect((await share(sideChatReference)).status()).toBe(201)
    await waitForSessionIdle(request, agent, parent)
    const shared = await (await request.get(path + '/messages')).text()
    expect(shared).toContain(one)
    expect(shared).not.toContain(cutoff)
    expect(shared).not.toContain('Any other metrics?')
    expect((await request.delete(chat)).status()).toBe(404)
    expect((await request.get(chat + '/messages')).status()).toBe(200)
    expect((await share(sideChatReference)).status()).toBe(201)
    expect((await request.get(sessions + '/' + sibling + '/messages')).status()).toBe(200)
    expect((await request.delete(path)).ok()).toBeTruthy()
    expect((await request.get(path + '/threads/page')).status()).toBe(404)
    expect((await request.get(chat + '/messages')).status()).toBe(404)
  } finally {
    await deleteAgentViaApi(request, agent)
  }
})

test('a discussion keeps the model from its first human reply across later mentions and a sibling', async ({
  request,
}, testInfo) => {
  const agent = await createAgent(request, uniqueName(testInfo, 'Thread inheritance'))
  const sessions = '/api/agents/' + agent.slug + '/sessions'
  const recorder = mockRecorder<{ type: string; agentSlug: string; sessionId: string; model: string }>()
  try {
    const original = 'claude-sonnet-4-6'
    const changed = 'claude-haiku-4-5'
    const res = await request.post(sessions, { data: { message: 'First plan', model: original } })
    expect(res.ok()).toBeTruthy()
    const parent = await res.json()
    await waitForSessionIdle(request, agent, parent)
    const path = sessions + '/' + parent.id
    const anchorMessageUuid = messages
      .parse(await (await request.get(path + '/messages')).json())
      .find((m) => m.type === 'user')!.id
    const one = randomUUID(),
      two = randomUUID()
    const post = async (id: string, text: string, invokeAgent = false) => {
      const response = await request.post(path + '/threads/' + id + '/replies', {
        data: {
          text,
          anchorMessageUuid,
          invokeAgent,
          requestId: randomUUID(),
          model: 'invalid-override',
        },
      })
      expect(response.status(), await response.text()).toBe(201)
      if (invokeAgent) expect((await response.json()).invocationStatus).toBe('delivered')
    }
    await post(one, 'For our team only')
    const change = await request.post(path + '/messages', { data: { content: 'Change models now', model: changed } })
    expect(change.ok()).toBeTruthy()
    await waitForSessionIdle(request, agent, parent)
    await post(two, 'Another topic')
    const list = async () =>
      (await (await request.get(path + '/threads')).json()).threads as {
        discussionId: string
        model: string
        childId?: string
      }[]
    expect(await list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ discussionId: one, model: original }),
        expect.objectContaining({ discussionId: two, model: changed }),
      ]),
    )
    await Promise.all([post(one, '@' + agent.name + ' help', true), post(one, '@' + agent.name + ' summarize', true)])
    await post(two, '@' + agent.name + ' another question', true)
    const rows = await list()
    const calls = (discussion: string) =>
      recorder
        .read()
        .filter(
          (r) =>
            r.type === 'sendMessage' &&
            r.sessionId === rows.find((row) => row.discussionId === discussion)?.childId,
        )
        .map((r) => r.model)
    // A queued send preserves the active runtime. Sending runtime options
    // mid-turn would interrupt the session. Check the next idle send too.
    expect(calls(one)).toHaveLength(2)
    expect(calls(one)[0]).toBe(original)
    expect([original, undefined]).toContain(calls(one)[1])
    const child = rows.find((row) => row.discussionId === one)!.childId
    await expect
      .poll(async () => (await (await request.get(sessions + '/' + child)).json()).isActive)
      .toBe(false)
    await post(one, 'after idle')
    expect(calls(one)).toHaveLength(3)
    expect(calls(one)[2]).toBe(original)
    expect(calls(two)).toEqual([changed])
    expect((await list()).filter(row => row.childId)).toHaveLength(2)
  } finally {
    await deleteAgentViaApi(request, agent)
  }
})
