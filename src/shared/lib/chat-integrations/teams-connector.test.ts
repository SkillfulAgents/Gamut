// @libsql-must-pass
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { chatIntegrations, teamsCards } from '../db/schema'
import { eq } from 'drizzle-orm'
import { PNG } from 'pngjs'
import { deliverMarkdown } from './chat-delivery'
import type { AgentIntegrationRecord, IntegrationSessionContext } from '../agent-integrations/types'
import type { TeamsConfig } from './config-schema'
import { TeamsConnector } from './teams-connector'
import { TeamsConversationStore } from './teams-conversation-store'
import { TeamsRequestError } from './teams-api'
import { agents } from '../agent-actor'
import * as errorReporting from '../error-reporting'
import { teamsExternalId, teamsParentChatId } from './teams-activity'
import { fetchTeamsFile, uploadTeamsFile } from './teams-files'
import { consumeOrCancelAwaitingInput } from './resolve-awaiting-input'
import { backgroundSettled } from '../background'

let db: AppDatabase
let database: TestDatabase
vi.mock('../db', () => ({ get db() { return db } }))
const microsoft = vi.hoisted(() => ({
  readSized: vi.fn(), containerFetch: vi.fn(), containerStatus: vi.fn(),
  send: vi.fn(), thread: vi.fn(), edit: vi.fn(), remove: vi.fn(), react: vi.fn(), getDoc: vi.fn(), putDoc: vi.fn(),
}))
vi.mock('./teams-api', async importOriginal => {
  const actual = await importOriginal<typeof import('./teams-api')>()
  return { ...actual, TeamsApi: class extends actual.TeamsApi {
    sendActivity = microsoft.send
    sendThreadActivity = microsoft.thread
    updateActivity = microsoft.edit
    deleteActivity = microsoft.remove
    setReaction = microsoft.react
  } }
})
vi.mock('../agent-actor', async importOriginal => ({
  ...await importOriginal<typeof import('../agent-actor')>(),
  agents: { require: async () => ({
    files: { getDoc: microsoft.getDoc, putDoc: microsoft.putDoc, readSized: microsoft.readSized },
    container: { fetch: microsoft.containerFetch, status: microsoft.containerStatus },
  }) },
}))
const tenant = '90fa4b61-4cb4-4bd0-a85f-17301a0d36ab'
const app = 'd7702938-cbc0-4813-b228-95cfc53fbe7f'
const user = 'e849e257-589b-4397-9635-e4e66ae6ba3d'
const colleague = '1883703e-15fa-4e29-b1d7-d953948453e3'
const serviceUrl = 'https://smba.trafficmanager.net/amer/'
const config: TeamsConfig = { tenantId: tenant, appId: app, clientSecret: 'test', deliveryMode: 'https',
  relay: { scope: 'local', endpointId: 'whep_test', url: 'https://platform.test/v1/hooks/whep_test' } }
const record = { id: 'installation', agentSlug: 'agent', provider: 'teams', config: JSON.stringify(config) } as AgentIntegrationRecord
const chatId = teamsExternalId('personal', 'a:personal')
const channel = '19:channel@thread.tacv2'
const thread = teamsExternalId('channel', channel, '1000')
const activity = {
  type: 'message', id: '1000', channelId: 'msteams', serviceUrl, text: 'Hello', from: { id: '29:user', name: 'Ada', aadObjectId: user },
  recipient: { id: '28:' + app, name: 'Gamut' }, conversation: { id: 'a:personal', conversationType: 'personal', tenantId: tenant },
  channelData: { tenant: { id: tenant } }, timestamp: '2026-11-01T17:42:53.000Z',
}
const channelActivity = {
  ...activity, conversation: { id: channel + ';messageid=1000', conversationType: 'channel', tenantId: tenant },
  channelData: { channel: { id: channel, name: 'Support' }, tenant: { id: tenant }, replyChain: { id: '1000' } },
  text: '<at>Gamut</at> check this', entities: [{ type: 'mention', text: '<at>Gamut</at>', mentioned: activity.recipient }],
}
let connector: TeamsConnector
let events = vi.fn()
async function open(savedConfig = config, installation = record) {
  const connector = new TeamsConnector(savedConfig, undefined, installation)
  connector.bindHost({ session: async () => undefined, relay: { attach: () => ({ detach() {}, isAttached: () => true }) } })
  connector.onEvent(events)
  await connector.connect()
  return connector
}
beforeEach(async () => {
  vi.resetAllMocks()
  database = await createTestDatabase()
  db = database.db
  await db.insert(chatIntegrations).values({ id: record.id, agentSlug: record.agentSlug, provider: 'teams', config: record.config, createdAt: new Date(), updatedAt: new Date() }).run()
  events = vi.fn().mockResolvedValue('accepted')
  microsoft.send.mockResolvedValue('2000')
  microsoft.thread.mockResolvedValue('2000')
  connector = await open()
})
afterEach(async () => {
  await connector.disconnect()
  await backgroundSettled()
  await database.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
function invocation(token: string, data: Record<string, unknown> = {}) {
  return { ...activity, type: 'invoke', name: 'adaptiveCard/action', id: '3000', replyToId: '2000',
    value: { action: { type: 'Action.Execute', verb: 'gamut.respond', data: { token, ...data } } } }
}

describe('Teams visuals in agent replies', () => {
  const png = (width: number, height: number) => PNG.sync.write(new PNG({ width, height }))

  it('shows the chart from the Teams prompt in a personal chat and offers the original only on file delivery', async () => {
    await connector.acceptActivity(activity)
    const input = await connector.prepareInput(events.mock.calls[0][0], { integration: record, externalId: chatId, actor: await agents.require(record.agentSlug) })
    const path = '/workspace/output/chart.png'
    const markdown = `![Chart description](${path})`
    expect(input.systemPrompt).toContain(markdown)
    const original = png(1500, 900)
    const fitted = png(1024, 614)
    microsoft.readSized.mockResolvedValue({ size: original.length, stream: new Response(new Uint8Array(original)).body })
    microsoft.containerStatus.mockResolvedValue({ status: 'running' })
    microsoft.containerFetch.mockResolvedValue(new Response(new Uint8Array(fitted)))

    await deliverMarkdown(connector, record.agentSlug, chatId, markdown, {})
    expect(microsoft.send.mock.lastCall?.[2].attachments).toEqual([{
      name: 'Chart description', contentType: 'image/png', contentUrl: `data:image/png;base64,${fitted.toString('base64')}`,
    }])
    expect(await db.select().from(teamsCards).all()).toEqual([])

    await connector.sendFile(chatId, original, 'chart.png', undefined, { workspacePath: path })
    expect(microsoft.send.mock.lastCall?.[2].attachments).toMatchObject([{
      name: 'chart.png', contentType: 'application/vnd.microsoft.teams.card.file.consent', content: { sizeInBytes: original.length },
    }])
  })

  it('posts a fitted preview of a full-width fenced diagram to its channel thread', async () => {
    await connector.acceptActivity(channelActivity)
    const drawn = png(1440, 180)
    const fitted = png(1024, 128)
    microsoft.containerStatus.mockResolvedValue({ status: 'running' })
    microsoft.containerFetch.mockResolvedValueOnce(new Response(new Uint8Array(drawn)))
      .mockResolvedValueOnce(new Response(new Uint8Array(fitted)))
    const result = await deliverMarkdown(connector, record.agentSlug, thread, '```mermaid\nflowchart LR\n  A --> B\n```', {})
    expect(result.undelivered).toEqual([])
    expect(microsoft.containerFetch.mock.calls.map(([path]) => path)).toEqual(['/render', '/render/chat-image'])
    expect(Buffer.from(microsoft.containerFetch.mock.calls[1][1].body)).toEqual(drawn)
    expect(microsoft.thread.mock.lastCall?.[5].attachments).toEqual([{
      name: 'mermaid.png', contentType: 'image/png', contentUrl: `data:image/png;base64,${fitted.toString('base64')}`,
    }])
  })

  it('sends a compatible static GIF directly, even with the agent asleep', async () => {
    await connector.acceptActivity(activity)
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
    await connector.sendFile(chatId, gif, 'pixel.gif', undefined, { asImage: true })
    expect(microsoft.send.mock.lastCall?.[2].attachments[0].contentType).toBe('image/gif')
    expect(microsoft.containerStatus).not.toHaveBeenCalled()
  })

  it('offers a large workspace image as an original file in a DM on an older container', async () => {
    await connector.acceptActivity(activity)
    const original = png(1800, 1000)
    microsoft.readSized.mockResolvedValue({ size: original.length, stream: new Response(new Uint8Array(original)).body })
    microsoft.containerStatus.mockResolvedValue({ status: 'running' })
    microsoft.containerFetch.mockResolvedValue(new Response(null, { status: 404 }))
    await deliverMarkdown(connector, record.agentSlug, chatId, '![Screenshot](/workspace/screenshot.png)', {})
    expect(microsoft.send.mock.lastCall?.[2].attachments).toMatchObject([{
      contentType: 'application/vnd.microsoft.teams.card.file.consent', name: 'screenshot.png', content: { sizeInBytes: original.length },
    }])
  })

  it('keeps an unsupported channel image as its source without reporting an incident', async () => {
    await connector.acceptActivity(channelActivity)
    const reporting = vi.spyOn(errorReporting, 'captureException').mockImplementation(() => {})
    try {
      const original = png(1440, 300)
      microsoft.readSized.mockResolvedValue({ size: original.length, stream: new Response(new Uint8Array(original)).body })
      microsoft.containerStatus.mockResolvedValue({ status: 'running' })
      microsoft.containerFetch.mockResolvedValue(new Response(null, { status: 422 }))
      const markdown = '![Diagram](/workspace/diagram.png)'
      await deliverMarkdown(connector, record.agentSlug, thread, markdown, {})
      expect(microsoft.thread.mock.lastCall?.[5].text).toBe(markdown)
      expect(reporting).not.toHaveBeenCalled()
    } finally {
      reporting.mockRestore()
    }
  })
})

describe('Teams conversations and native activities', () => {
  it('drops a delayed typing update when the streamed answer has already finished', async () => {
    await connector.acceptActivity(activity)
    const lookup = TeamsConversationStore.prototype.reference
    const wait = Promise.withResolvers<void>()
    const reference = vi.spyOn(TeamsConversationStore.prototype, 'reference').mockImplementationOnce(async function (this: TeamsConversationStore, id) {
      await wait.promise
      return lookup.call(this, id)
    })
    try {
      const typing = connector.startWorking(chatId)
      await connector.stopWorking(chatId)
      await connector.finalizeStreamingMessage(chatId, '2000', 'Finished.')
      wait.resolve()
      await typing
      expect(microsoft.edit).toHaveBeenCalledWith(serviceUrl, 'a:personal', '2000', expect.objectContaining({ text: 'Finished.' }))
      expect(microsoft.send).not.toHaveBeenCalled()
    } finally {
      wait.resolve()
      reference.mockRestore()
    }
  })

  it('keeps one typing request in flight and refreshes four seconds after the last request finishes', async () => {
    await connector.acceptActivity(activity)
    const now = vi.spyOn(Date, 'now')
    const sending = Promise.withResolvers<string>()
    microsoft.send.mockReturnValueOnce(sending.promise)
    try {
      const first = connector.startWorking(chatId)
      await vi.waitFor(() => expect(microsoft.send).toHaveBeenCalledTimes(1))
      now.mockReturnValue(15_000)
      await connector.startWorking(chatId)
      expect(microsoft.send).toHaveBeenCalledTimes(1)
      sending.resolve('')
      await first
      now.mockReturnValue(18_999)
      await connector.startWorking(chatId)
      expect(microsoft.send).toHaveBeenCalledTimes(1)
      now.mockReturnValue(19_000)
      await connector.startWorking(chatId)
      expect(microsoft.send).toHaveBeenCalledTimes(2)
      const signal = microsoft.send.mock.lastCall![4] as AbortSignal
      await connector.sendMessage(chatId, { text: 'Ready.' })
      expect(signal.aborted).toBe(true)
    } finally {
      sending.resolve('')
      now.mockRestore()
    }
  })

  it('restores an authenticated DM destination across connector recreation and prepares display metadata', async () => {
    expect(await connector.acceptActivity(activity)).toBe('accepted')
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ externalId: chatId, payload: expect.objectContaining({
      userId: user, userName: 'Ada', chatName: 'Ada', text: 'Hello', display: expect.objectContaining({ conversationUrl: expect.stringContaining('teams.microsoft.com/l/chat/0/0?') }),
    }) }))
    await connector.disconnect()
    connector = await open()
    await connector.sendMessage(chatId, { text: 'Hi' })
    await connector.startWorking(chatId)
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, 'a:personal', { type: 'message', text: 'Hi', textFormat: 'markdown' }, undefined)
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, 'a:personal', { type: 'typing' }, undefined, expect.any(AbortSignal))
  })
  it('rejects identity mismatch and ignores missing mentions, including subsequent channel replies', async () => {
    expect(await connector.acceptActivity({ ...activity, channelData: { tenant: { id: colleague } } })).toBe('rejected')
    expect(await connector.acceptActivity({ ...activity, recipient: { id: '28:' + colleague } })).toBe('rejected')
    expect(await connector.acceptActivity({ ...activity, from: { id: 'anonymous' } })).toBe('rejected')
    await connector.acceptActivity({ ...channelActivity, entities: [] })
    await connector.acceptActivity({ ...channelActivity, entities: [{ type: 'mention', mentioned: { id: colleague } }] })
    expect(events).not.toHaveBeenCalled()
    expect((await connector.listChatUsers()).items).toEqual([])
    expect((await connector.listChatChannels()).items).toEqual([])
    await connector.acceptActivity(channelActivity)
    await connector.acceptActivity({ ...channelActivity, id: '1001', replyToId: '1000', entities: [] })
    await connector.acceptActivity({ ...channelActivity, id: '1002', replyToId: '1000' })
    expect(events).toHaveBeenCalledTimes(2)
    expect(events.mock.calls.map(([e]) => [e.externalId, e.payload.text])).toEqual([[thread, 'check this'], [thread, 'check this']])
    await connector.sendMessage(thread, { text: 'Reply' })
    expect(microsoft.thread).toHaveBeenCalledWith(serviceUrl, channel, '1000', channel + ';messageid=1000', 'channel', expect.objectContaining({ text: 'Reply' }))
    await connector.sendMessage(teamsParentChatId(thread)!, { text: 'New post' })
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, channel, expect.objectContaining({ text: 'New post' }), undefined)
  })
  it('keeps top-level personal messages together and places explicit thread replies in separate sessions', async () => {
    const channelData = { ...activity.channelData, chat: { id: 'a:personal' }, replyChain: { id: '1000' } }
    await connector.acceptActivity({ ...activity, channelData })
    await connector.acceptActivity({ ...activity, id: '1001', channelData })
    expect(events.mock.calls.map(([e]) => e.externalId)).toEqual([chatId, teamsExternalId('personal', 'a:personal', '1000')])
  })
  it('discovers named recipients and channels after contact and forgets an uninstalled DM', async () => {
    await connector.acceptActivity(activity)
    await connector.acceptActivity(channelActivity)
    expect((await connector.listChatUsers()).items).toEqual([{ id: user, name: 'Ada' }])
    expect((await connector.listChatChannels()).items).toEqual([{ id: teamsParentChatId(thread), name: 'Support', isMember: true }])
    expect(await connector.resolveDirectChat(user)).toBe(chatId)
    await expect(connector.resolveDirectChat(colleague)).rejects.toThrow()
    await connector.acceptActivity({ ...activity, from: { ...activity.from, aadObjectId: colleague, name: 'Grace' },
      conversation: { ...activity.conversation, id: 'a:colleague' } })
    expect(await connector.resolveDirectChat(colleague)).toBe(teamsExternalId('personal', 'a:colleague'))
    await connector.acceptActivity({ ...activity, type: 'installationUpdate', action: 'remove' })
    expect((await connector.listChatUsers()).items).toEqual([{ id: colleague, name: 'Grace' }])
    await expect(connector.resolveDirectChat(user)).rejects.toThrow()
    await expect(connector.sendMessage(chatId, { text: 'Cancelled' })).rejects.toThrow('no longer available')
  })
  it('removes every channel of an uninstalled team and preserves unrelated personal conversations', async () => {
    const teamId = '19:general@thread.tacv2'
    await connector.acceptActivity(activity)
    await connector.acceptActivity({ ...channelActivity, channelData: { ...channelActivity.channelData, team: { id: teamId } } })
    await connector.acceptActivity({ ...channelActivity, type: 'installationUpdate', action: 'remove-upgrade',
      conversation: { ...channelActivity.conversation, id: teamId }, channelData: { tenant: { id: tenant }, team: { id: teamId } } })
    expect((await connector.listChatChannels()).items).toEqual([])
    expect(await connector.resolveDirectChat(user)).toBe(chatId)
    await expect(connector.sendMessage(thread, { text: 'Old thread' })).rejects.toThrow('no longer available')
  })
  it('edits partial messages, splits long replies, and adds and removes a native eyes reaction', async () => {
    await connector.acceptActivity(activity)
    const event = events.mock.calls[0][0]
    await connector.acknowledgeInput(event)
    expect(microsoft.react).toHaveBeenCalledWith(serviceUrl, 'a:personal', '1000', '1f440_eyes', true)
    connector.releaseAcknowledgements(chatId)
    await backgroundSettled()
    expect(microsoft.react).toHaveBeenCalledWith(serviceUrl, 'a:personal', '1000', '1f440_eyes', false)
    await connector.sendStreamingUpdate(chatId, 'Partial')
    await connector.sendStreamingUpdate(chatId, 'More', '2000')
    await connector.finalizeStreamingMessage(chatId, '2000', 'a'.repeat(8100))
    expect(microsoft.edit).toHaveBeenCalledWith(serviceUrl, 'a:personal', '2000', expect.objectContaining({ text: 'More' }))
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, 'a:personal', expect.objectContaining({ text: 'a'.repeat(100) }), undefined)
  })
})
describe('Teams cards and files', () => {
  it.each([404, 503])('retires both questions and forwards the next turn when one card edit returns %s', async status => {
    const report = vi.spyOn(errorReporting, 'captureException')
    await connector.acceptActivity(activity)
    for (const id of ['q1', 'q2']) {
      microsoft.send.mockResolvedValueOnce('activity-' + id)
      await connector.sendUserRequestCard(chatId, { type: 'question_request', toolUseId: id, questions: [{ question: id }] })
    }
    await connector.sendFile(chatId, Buffer.from('attachment'), 'file.txt', undefined, { workspacePath: 'file.txt' })
    microsoft.edit.mockRejectedValueOnce(new TeamsRequestError(status))

    const session = { live: async () => ({ isAwaitingInput: false, openRequests: [] }), cancelAwaiting: vi.fn() }
    const input = { connector, chatId, session, messageText: 'A fresh turn', hasFiles: false }
    expect(await consumeOrCancelAwaitingInput(input)).toBe(false)
    expect(microsoft.edit.mock.calls.map(call => call[2]).sort()).toEqual(['activity-q1', 'activity-q2'])
    expect(await db.select({ request: teamsCards.requestId }).from(teamsCards).all()).toEqual([{ request: null }])
    expect(await consumeOrCancelAwaitingInput(input)).toBe(false)
    expect(microsoft.edit).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenCalledTimes(status === 404 ? 0 : 1)
    report.mockRestore()
  })

  it('validates request, sender, scope and card id before handing a structured native answer to Gamut', async () => {
    await connector.acceptActivity(activity)
    await connector.sendUserRequestCard(chatId, { type: 'question_request', toolUseId: 'question-1',
      questions: [{ question: 'Choose', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }, { question: 'Why?' }] })
    const [row] = await db.select().from(teamsCards).all()
    expect(await connector.sessionsToRecover()).toEqual([{ externalId: chatId }])
    const press = invocation(row.token, { q0: '1,0', q1: 'Because' })
    expect(microsoft.send.mock.calls.at(-1)?.[2].attachments[0].content.actions[0].type).toBe('Action.Execute')
    for (const attempt of [
      { ...press, from: { ...activity.from, aadObjectId: colleague } }, { ...press, replyToId: 'other-card' },
      { ...press, conversation: { ...activity.conversation, id: 'other-chat' } }, invocation(row.token, { q0: '9', q1: 'Because' }),
    ]) expect(await connector.acceptActivity(attempt)).toMatchObject({ body: { statusCode: 400 } })
    expect(await connector.acceptActivity(press)).toMatchObject({ body: { statusCode: 200 } })
    expect(events).toHaveBeenCalledWith({ type: 'response', externalId: chatId, requestKind: 'input', requestId: 'question-1', value: { Choose: 'B, A', 'Why?': 'Because' } })
    await connector.deliver({ externalId: chatId } as IntegrationSessionContext, { type: 'request-resolved', requestId: 'question-1', kind: 'question', outcome: 'answered', scope: { agentSlug: 'agent' } })
    expect(await connector.sessionsToRecover()).toEqual([])
    expect(microsoft.edit.mock.calls[0][3].attachments[0].content.actions).toBeUndefined()
    expect(await connector.acceptActivity(press)).toMatchObject({ body: { statusCode: 400 } })
  })
  it.each(['allow', 'deny'] as const)('handles %s from the posted button after a restart and credential rotation, without a Teams card row', async decision => {
    await connector.acceptActivity(activity)
    await connector.sendUserRequestCard(chatId, { type: 'question_request', toolUseId: 'review:review-1:agent', questions: [{ question: 'Read this file?' }] })
    const actions = microsoft.send.mock.lastCall![2].attachments[0].content.actions
    expect(actions.map((action: { title: string }) => action.title)).toEqual(['Allow', 'Deny'])
    expect(await db.select().from(teamsCards).all()).toEqual([])
    const button = actions[decision === 'allow' ? 0 : 1]
    expect(button.fallback).toMatchObject({ type: 'Action.Submit', data: button.data })

    await connector.disconnect()
    const rotated = { ...config, clientSecret: 'rotated-secret' }
    connector = await open(rotated, { ...record, config: JSON.stringify(rotated) })
    events.mockImplementation(event => { event.onReviewResult?.(true) })
    if (decision === 'allow') {
      expect(await connector.acceptActivity({ ...activity, type: 'invoke', name: 'adaptiveCard/action', replyToId: '2000', value: { action: button } }))
        .toMatchObject({ body: { statusCode: 200 } })
    } else {
      expect(await connector.acceptActivity({ ...activity, replyToId: '2000', value: button.fallback.data })).toBe('accepted')
    }
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', externalId: chatId, requestKind: 'review', requestId: 'review-1', value: decision }))
    expect(microsoft.edit).toHaveBeenCalledWith(serviceUrl, 'a:personal', '2000', expect.anything())
    expect(await db.select().from(teamsCards).all()).toEqual([])
  })

  it('edits the clicked card with an already-handled notice if the shared review has settled', async () => {
    await connector.acceptActivity(activity)
    await connector.sendUserRequestCard(chatId, { type: 'question_request', toolUseId: 'review:review-1:agent', questions: [{ question: 'Continue?' }] })
    const button = microsoft.send.mock.lastCall![2].attachments[0].content.actions[0]
    events.mockImplementation(event => { event.onReviewResult?.(false) })
    const result = await connector.acceptActivity({ ...activity, type: 'invoke', name: 'adaptiveCard/action', replyToId: '2000', value: { action: button } })
    expect(JSON.stringify(result)).toMatch(/already handled/i)
    expect(microsoft.edit).toHaveBeenCalledWith(serviceUrl, 'a:personal', '2000', expect.anything())
    expect(JSON.stringify(microsoft.edit.mock.lastCall![3])).toMatch(/already handled/i)
    expect(await db.select().from(teamsCards).all()).toEqual([])
  })

  it('checks the intended Teams user and conversation before submitting a review decision', async () => {
    await connector.acceptActivity(channelActivity)
    await connector.sendUserRequestCard(thread, { type: 'question_request', toolUseId: 'review:review-1:agent', questions: [{ question: 'Continue?' }] }, 'session', colleague)
    const button = microsoft.thread.mock.lastCall![5].attachments[0].content.actions[0]
    const press = { ...channelActivity, type: 'invoke', name: 'adaptiveCard/action', replyToId: '2000',
      from: { ...channelActivity.from, aadObjectId: colleague }, value: { action: button } }
    events.mockClear()
    for (const invalid of [
      { ...press, from: channelActivity.from },
      { ...press, conversation: activity.conversation, channelData: activity.channelData },
      { ...press, conversation: { ...channelActivity.conversation, id: channel + ';messageid=1007' }, channelData: { ...channelActivity.channelData, replyChain: { id: '1007' } } },
      { ...press, value: { action: { ...button, data: { ...button.data, answer: 'perhaps' } } } },
      { ...press, value: { action: { ...button, data: { ...button.data, review: button.data.review + 'changed' } } } },
    ]) expect(await connector.acceptActivity(invalid)).toMatchObject({ body: { statusCode: 400 } })
    expect(events).not.toHaveBeenCalled()
    events.mockImplementation(event => { event.onReviewResult?.(true) })
    expect(await connector.acceptActivity(press)).toMatchObject({ body: { statusCode: 200 } })
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', externalId: thread, requestKind: 'review', requestId: 'review-1', value: 'allow' }))
  })

  it('still accepts an outstanding review card posted by an earlier version', async () => {
    await connector.acceptActivity(activity)
    const token = '0fcf9847-beca-4f32-841f-d9731a2ac45b'
    const store = new TeamsConversationStore(record.id, tenant, app)
    await store.saveCard(chatId, token, 'old-review', { kind: 'review', question: 'Continue?' }, user)
    await store.bindCard(token, '2000')
    expect(await connector.acceptActivity(invocation(token, { answer: 'deny' }))).toMatchObject({ body: { statusCode: 200 } })
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'response', externalId: chatId, requestKind: 'review', requestId: 'old-review', value: 'deny' }))
  })
  it('uploads only the exact bytes offered, after authenticated personal consent, then replaces the card with the actual file', async () => {
    await connector.acceptActivity(activity)
    const bytes = Buffer.from('contents')
    await connector.sendFile(chatId, bytes, 'report.txt', 'Report', { workspacePath: 'report.txt' })
    const [row] = await db.select().from(teamsCards).all()
    const url = 'https://gamut.sharepoint.com/up?auth=example'
    const consent = { ...activity, type: 'invoke', name: 'fileConsent/invoke', replyToId: '2000',
      value: { action: 'accept', context: { token: row.token }, uploadInfo: { uploadUrl: url, contentUrl: 'https://gamut.sharepoint.com/report.txt', uniqueId: 'item', fileType: 'txt' } } }
    const upload = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', upload)
    microsoft.getDoc.mockResolvedValue(bytes)
    expect(await connector.acceptActivity(consent)).toEqual({ status: 200 })
    expect(upload).not.toHaveBeenCalled()
    const receipt = events.mock.calls.at(-1)![0]
    expect(receipt).toMatchObject({ id: 'teams-file-consent:' + row.token, payload: { kind: 'teams.file-consent' } })
    expect(await connector.handleProviderInput(receipt, { integration: record, externalId: chatId })).toBe(true)
    expect(upload).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'PUT', redirect: 'error', headers: expect.objectContaining({ 'Content-Range': 'bytes 0-7/8' }) }))
    expect(microsoft.edit.mock.calls.at(-1)?.[3].attachments[0]).toMatchObject({ contentType: 'application/vnd.microsoft.teams.card.file.info', name: 'report.txt' })
    expect(await connector.acceptActivity(consent)).toEqual({ status: 403 })
  })
  it('consumes a changed workspace file without sending its new contents or starting an agent turn', async () => {
    await connector.acceptActivity(activity)
    await connector.sendFile(chatId, Buffer.from('offered'), 'report.txt', undefined, { workspacePath: 'report.txt' })
    const [row] = await db.select().from(teamsCards).all()
    const url = 'https://tenant.sharepoint.com/file'
    const consent = { action: 'accept', context: { token: row.token }, uploadInfo: { uploadUrl: url, contentUrl: url, uniqueId: 'item', fileType: 'txt' } }
    expect(await connector.acceptActivity({ ...activity, type: 'invoke', name: 'fileConsent/invoke', value: consent })).toEqual({ status: 200 })
    microsoft.getDoc.mockResolvedValue(Buffer.from('different'))
    const upload = vi.fn()
    vi.stubGlobal('fetch', upload)
    const receipt = events.mock.calls.at(-1)![0]
    expect(await connector.handleProviderInput(receipt, { integration: record, externalId: chatId })).toBe(true)
    expect(upload).not.toHaveBeenCalled()
    expect(microsoft.edit.mock.calls.at(-1)![3].text).toContain('changed')
  })
  it('accepts Microsoft download info in DMs and prevents redirects to arbitrary destinations', async () => {
    const url = 'https://gamut.sharepoint.com/shared/file'
    const file = { name: 'report.pdf', contentType: 'application/vnd.microsoft.teams.file.download.info', content: { downloadUrl: url } }
    await connector.acceptActivity({ ...activity, text: '', attachments: [file] })
    expect(events.mock.calls[0][0].payload.files).toEqual([{ name: file.name, url }])
    await connector.acceptActivity({ ...activity, text: '', attachments: [{ ...file, content: { downloadUrl: 'http://127.0.0.1/' } }] })
    expect(events).toHaveBeenCalledTimes(1)
    const download = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://unrelated.example/file' } }))
    vi.stubGlobal('fetch', download)
    await expect(fetchTeamsFile(url)).rejects.toThrow('Unrecognized Microsoft')
    expect(download).toHaveBeenCalledTimes(1)
  })
  it('discards offers on decline without touching file bytes or issuing any upload', async () => {
    await connector.acceptActivity(activity)
    await connector.sendFile(chatId, Buffer.from('offer'), 'private.txt', undefined, { workspacePath: 'private.txt' })
    const [row] = await db.select().from(teamsCards).all()
    const result = await connector.acceptActivity({ ...activity, type: 'invoke', name: 'fileConsent/invoke', replyToId: '2000', value: { action: 'decline', context: { token: row.token } } })
    expect(result).toEqual({ status: 200 })
    await connector.handleProviderInput(events.mock.calls.at(-1)![0], { integration: record, externalId: chatId })
    expect(microsoft.getDoc).not.toHaveBeenCalled()
    expect(await db.select().from(teamsCards).where(eq(teamsCards.token, row.token)).get()).toBeUndefined()
  })
})

describe('Teams delivery boundaries', () => {
  it('downloads pasted channel images with the connected bot’s cached token and writes each image into the workspace', async () => {
    const images = ['1234', '4567'].map(id => serviceUrl + `v3/attachments/${id}/views/original`)
    await connector.acceptActivity({ ...channelActivity, attachments: [
      ...images.map(contentUrl => ({ contentType: 'image/png', contentUrl })),
      { contentType: 'text/html', content: '<img src="http://internal/metadata">' },
    ] })
    const tokenUrl = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`
    const fetch = vi.fn<typeof globalThis.fetch>(async url => url === tokenUrl
      ? Response.json({ access_token: 'cached', expires_in: 3600, token_type: 'Bearer' }) : new Response('image bytes'))
    vi.stubGlobal('fetch', fetch)
    await connector.api.checkCredentials()
    const result = await connector.prepareInput(events.mock.calls[0][0], { integration: record, externalId: thread, actor: await agents.require(record.agentSlug) })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([tokenUrl, ...images])
    for (const url of images) expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ headers: { Authorization: 'Bearer cached' }, redirect: 'error' }))
    expect(microsoft.putDoc).toHaveBeenCalledTimes(2)
    expect(microsoft.putDoc).toHaveBeenCalledWith(expect.stringMatching(/^uploads\/image-1-\d+\.png$/), Buffer.from('image bytes'))
    expect(result.text).toContain('/workspace/uploads/')
  })
  it('delivers a shared-scope artifact through an authenticated Gamut download route', async () => {
    vi.stubEnv('AUTH_MODE', 'true')
    vi.stubEnv('HOST_PUBLIC_URL', 'https://gamut.example')
    await connector.acceptActivity(channelActivity)
    await connector.sendFile(thread, Buffer.from('private file'), 'plan.txt', 'Project plan', { workspacePath: '/workspace/Project plans/plan.txt' })
    const action = microsoft.thread.mock.calls.at(-1)?.[5].attachments[0].content.actions[0]
    expect(action).toMatchObject({ type: 'Action.OpenUrl', url: 'https://gamut.example/api/agents/agent/files/Project%20plans/plan.txt' })
    vi.stubEnv('AUTH_MODE', 'false')
    await expect(connector.sendFile(thread, Buffer.from('private file'), 'plan.txt', undefined, { workspacePath: 'plan.txt' })).rejects.toThrow('personal Teams delivery')
  })
  it('binds a shared-conversation card to the current authenticated sender even when a different person began the thread', async () => {
    await connector.acceptActivity(channelActivity)
    await connector.acceptActivity({ ...channelActivity, id: '1003', from: { ...activity.from, aadObjectId: colleague } })
    const route = connector.resolveRoute(events.mock.calls.at(-1)?.[0])
    expect(route.replyTarget.respondentId).toBe(colleague)
    await connector.sendUserRequestCard(thread, { type: 'question_request', toolUseId: 'input-43', questions: [{ question: 'Continue?' }] }, 'session', route.replyTarget.respondentId)
    const [row] = await db.select().from(teamsCards).all()
    expect(row.respondentId).toBe(colleague)
    const press = { ...invocation(row.token, { q0: 'Yes' }), conversation: channelActivity.conversation, channelData: channelActivity.channelData }
    expect(await connector.acceptActivity(press)).toMatchObject({ body: { statusCode: 400 } })
    expect(await connector.acceptActivity({ ...press, from: { ...activity.from, aadObjectId: colleague } })).toMatchObject({ body: { statusCode: 200 } })
  })
  it('resumes an interrupted upload at the first missing byte reported by OneDrive', async () => {
    const chunk = 16 * 320 * 1024
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 416 }))
      .mockResolvedValueOnce(Response.json({ nextExpectedRanges: [`${chunk}-`] }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    await uploadTeamsFile('https://tenant.sharepoint.com/upload', Buffer.alloc(chunk + 1))
    expect(fetch.mock.calls[2][1].headers['Content-Range']).toBe(`bytes ${chunk}-${chunk}/${chunk + 1}`)
  })
  it('uploads a large file in ordered OneDrive fragments with byte-accurate ranges', async () => {
    const chunk = 16 * 320 * 1024
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 202 })).mockResolvedValueOnce(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    await uploadTeamsFile('https://tenant.sharepoint.com/upload', Buffer.alloc(chunk + 1))
    expect(fetch.mock.calls.map(call => call[1].headers['Content-Range'])).toEqual([`bytes 0-${chunk - 1}/${chunk + 1}`, `bytes ${chunk}-${chunk}/${chunk + 1}`])
  })
})
