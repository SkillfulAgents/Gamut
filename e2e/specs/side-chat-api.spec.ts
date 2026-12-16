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
const receipt = z.object({ id: z.string(), initialMessageUuid: z.string().uuid(), replayed: z.boolean() })
const turns = z.object({ turns: z.array(z.object({ uuid: z.string(), text: z.string(), type: z.string() })) })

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
    const root = path + '/side-chats'
    const first = { anchorMessageUuid, requestId: randomUUID(), message: 'What should we measure?' }
    const second = { anchorMessageUuid, requestId: randomUUID(), message: 'Who is responsible?' }
    const start = async (data: typeof first) => {
      const response = await request.post(root, { data })
      expect(response.ok()).toBeTruthy()
      return receipt.parse(await response.json())
    }
    const [a, b, retry] = await Promise.all([start(first), start(second), start(first)])
    expect(a.id).not.toBe(b.id)
    expect(a.id).toBe(retry.id)
    expect(a.initialMessageUuid).toBe(retry.initialMessageUuid)
    expect(a.replayed).not.toBe(retry.replayed)
    const chat = root + '/' + a.id
    const readChild = async () => turns.parse(await (await request.get(chat + '/messages')).json()).turns
    await expect.poll(async () => (await readChild()).length).toBe(2)
    expect((await readChild())[0]).toEqual({ type: 'user', text: first.message, uuid: a.initialMessageUuid })
    // A gated input route must reach the same validator as a main-session decision.
    expect((await request.post(chat + '/answer-question', { data: {} })).status()).toBe(400)
    expect((await request.post(chat + '/typing', { data: {} })).status()).toBe(200)
    const cutoff = (await readChild())[1].uuid
    const sideChatReference = { version: 1, childId: a.id, throughMessageUuid: cutoff }
    const seen = (throughMessageUuid: string) => request.post(chat + '/read', { data: { throughMessageUuid } })
    await expect.poll(async () => (await seen(cutoff)).status()).toBe(200)
    for (const suffix of ['/messages', '/raw-log', '/stream', '/side-chats']) {
      expect((await request.get(sessions + '/' + a.id + suffix, { timeout: 5000 })).status()).toBe(404)
    }
    expect((await request.post(chat + '/messages', { data: { content: 'Any other metrics?' } })).status()).toBe(201)
    await expect.poll(async () => (await readChild()).length).toBe(4)
    const last = (await readChild())[3].uuid
    await expect.poll(async () => (await seen(last)).status()).toBe(200)
    expect((await seen(cutoff)).status()).toBe(409)
    expect((await request.patch(chat, { data: { name: 'Metrics' } })).ok()).toBeTruthy()
    const list = await (await request.get(root)).json()
    expect(list.chats).toHaveLength(2)
    expect(list.chats).toContainEqual(expect.objectContaining({ id: a.id, name: 'Metrics' }))
    expect((await request.post(chat + '/interrupt', { data: {} })).ok()).toBeTruthy()
    expect(await readParent()).toEqual(original)
    expect((await listSessions(request, agent)).map((s) => s.id)).toEqual([parent.id])
    const share = (reference: typeof sideChatReference) =>
      request.post(path + '/messages', {
        data: { content: 'Consider this finding.', sideChatReference: reference },
      })
    expect((await share({ ...sideChatReference, throughMessageUuid: anchorMessageUuid! })).status()).toBe(409)
    expect(await readParent()).toEqual(original)
    expect((await share(sideChatReference)).status()).toBe(201)
    await waitForSessionIdle(request, agent, parent)
    const shared = await (await request.get(path + '/messages')).text()
    expect(shared).toContain(cutoff)
    expect(shared).not.toContain('Any other metrics?')
    expect((await request.delete(chat)).status()).toBe(204)
    expect((await share(sideChatReference)).status()).toBe(409)
    expect((await request.get(root + '/' + b.id + '/messages')).status()).toBe(200)
    expect((await request.delete(path)).ok()).toBeTruthy()
    expect((await request.get(root)).status()).toBe(404)
    expect((await request.get(chat + '/messages')).status()).toBe(404)
  } finally {
    await deleteAgentViaApi(request, agent)
  }
})
