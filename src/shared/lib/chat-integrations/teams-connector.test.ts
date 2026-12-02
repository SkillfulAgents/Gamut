// @libsql-must-pass
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { chatIntegrations, chatIntegrationSessions } from '../db/schema'
import { eq } from 'drizzle-orm'
import { PNG } from 'pngjs'
import { deliverMarkdown } from './chat-delivery'
import type { AgentIntegrationRecord, IntegrationSessionContext } from '../agent-integrations/types'
import type { TeamsConfig } from './config-schema'
import { TeamsConnector } from './teams-connector'
import { TeamsConversationStore } from './teams-conversation-store'
import { teamsSessionCards } from './teams-card-schema'
import { TeamsRequestError } from './teams-api'
import { agents } from '../agent-actor'
import * as errorReporting from '../error-reporting'
import { teamsExternalId, teamsParentChatId } from './teams-activity'
import { fetchTeamsFile, uploadTeamsFile } from './teams-files'
import { consumeOrCancelAwaitingInput } from './resolve-awaiting-input'
import { backgroundSettled } from '../background'
import { archiveAgentIntegrationSession, getAgentIntegrationSession, createAgentIntegrationSession } from '../services/agent-integration-session-service'
import { deliveryStore } from '../agent-integrations/delivery-store'
import { agentIntegrationManager } from '../agent-integrations/agent-integration-manager'
import { getOrCreateProxyToken } from '../proxy/token-store'
import xAgentChat from '@/api/routes/x-agent-chat'

let db: AppDatabase
let database: TestDatabase
vi.mock('../db', () => ({ get db() { return db } }))
const microsoft = vi.hoisted(() => ({
  readSized: vi.fn(), containerFetch: vi.fn(), containerStatus: vi.fn(),
  channels: vi.fn(), send: vi.fn(), thread: vi.fn(), edit: vi.fn(), remove: vi.fn(), react: vi.fn(), putDoc: vi.fn(),
}))
vi.mock('./teams-api', async importOriginal => {
  const actual = await importOriginal<typeof import('./teams-api')>()
  return { ...actual, TeamsApi: class extends actual.TeamsApi {
    listChannels = microsoft.channels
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
    config: { read: async () => ({ doc: null, revision: 0 }) },
    files: { getDoc: async () => null, putDoc: microsoft.putDoc, readSized: microsoft.readSized },
    container: { fetch: microsoft.containerFetch, status: microsoft.containerStatus },
    sessions: { register: vi.fn(), updateMetadata: vi.fn() },
    messages: { deliver: vi.fn() },
  }) },
}))
const sized = (data: Uint8Array) => ({ size: data.length, stream: new Response(new Uint8Array(data)).body })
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
const teamId = '19:general@thread.tacv2'
const thread = teamsExternalId('channel', channel, '1000')
const activity = {
  type: 'message', id: '1000', channelId: 'msteams', serviceUrl, text: 'Hello', from: { id: '29:user', name: 'Ada', aadObjectId: user },
  recipient: { id: '28:' + app, name: 'Gamut' }, conversation: { id: 'a:personal', conversationType: 'personal', tenantId: tenant },
  channelData: { tenant: { id: tenant } }, timestamp: '2026-11-01T17:42:53.000Z',
}
const channelActivity = {
  ...activity, conversation: { id: channel + ';messageid=1000', conversationType: 'channel', tenantId: tenant },
  channelData: { team: { id: teamId }, channel: { id: channel, name: 'Support' }, tenant: { id: tenant }, replyChain: { id: '1000' } },
  text: '<at>Gamut</at> check this', entities: [{ type: 'mention', text: '<at>Gamut</at>', mentioned: activity.recipient }],
}
let connector: TeamsConnector
let events = vi.fn()
async function open(savedConfig = config, installation = record, createMapping = true) {
  const connector = new TeamsConnector(savedConfig, undefined, installation)
  connector.bindHost({
    session: async () => undefined,
    ensureSession: externalId => agentIntegrationManager.ensureSession(installation.id, externalId),
    relay: { attach: () => ({ detach() {}, isAttached: () => true }) },
  })
  connector.onEvent(async event => {
    const result = await events(event)
    if (result === 'accepted' && event.type === 'input') {
      const route = connector.resolveRoute(event)
      if ('sessionReference' in route && route.sessionReference) {
        await deliveryStore.accept(installation.id, event, route)
        if (createMapping && !(await getAgentIntegrationSession(installation.id, event.externalId))) {
          await createAgentIntegrationSession({ integrationId: installation.id, externalChatId: event.externalId,
            sessionId: crypto.randomUUID(), sessionReference: route.sessionReference })
        }
      }
    }
    return result
  })
  await connector.connect()
  return connector
}
beforeEach(async () => {
  vi.resetAllMocks()
  database = await createTestDatabase()
  db = database.db
  await db.insert(chatIntegrations).values({ id: record.id, agentSlug: record.agentSlug, provider: 'teams', config: record.config, createdAt: new Date(), updatedAt: new Date() }).run()
  events = vi.fn().mockResolvedValue('accepted')
  microsoft.channels.mockResolvedValue([{ id: channel, name: 'Support' }])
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

async function savedCards(id = chatId) {
  const session = await db.select({ raw: chatIntegrationSessions.providerData }).from(chatIntegrationSessions)
    .where(eq(chatIntegrationSessions.externalChatId, id)).get()
  return teamsSessionCards.parse(JSON.parse(session?.raw ?? '{}').cards ?? {})
}

it('separately confirms an external installation and its first successful reply to an authenticated sender', async () => {
  const provisionedApp = { app: { id: app }, directoryId: 'directory', name: 'Gamut', iconSet: true,
    installMode: 'external' as const, publicationStatus: 'published' as const, installed: false, roundTripVerified: false,
    installUrl: 'https://teams.microsoft.com/l/app/catalog-id' }
  const saved = { ...config, provisionedApp }
  await db.update(chatIntegrations).set({ config: JSON.stringify(saved) }).where(eq(chatIntegrations.id, record.id)).run()
  connector = await open(saved)
  const status = async () => {
    const row = await db.select({ config: chatIntegrations.config }).from(chatIntegrations).where(eq(chatIntegrations.id, record.id)).get()
    return JSON.parse(row!.config).provisionedApp
  }
  await connector.acceptActivity({ ...activity, recipient: { id: '28:' + crypto.randomUUID() } })
  expect(await status()).toMatchObject({ installed: false, roundTripVerified: false })
  await connector.acceptActivity({ ...activity, type: 'installationUpdate', action: 'add' })
  expect(await status()).toMatchObject({ installed: true, roundTripVerified: false })
  await connector.acceptActivity(activity)
  microsoft.send.mockRejectedValueOnce(new Error('offline'))
  await expect(connector.sendMessage(chatId, { text: 'reply' })).rejects.toThrow('offline')
  expect((await status()).roundTripVerified).toBe(false)
  await connector.sendMessage(chatId, { text: 'reply' })
  expect(await status()).toMatchObject({ installed: true, roundTripVerified: true })
})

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
    expect(await savedCards()).toEqual({})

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

  it.each(['cleared DM', 'thread-only DM', 'timed-out DM'] as const)('delivers a proactive file to the root of a %s', async history => {
    if (history === 'thread-only DM') {
      await connector.acceptActivity({ ...activity, id: '1001', channelData: { ...activity.channelData, replyChain: { id: '1000' } } })
    } else {
      await connector.acceptActivity(activity)
      const previous = await getAgentIntegrationSession(record.id, chatId)
      await deliveryStore.cancel(record.id, chatId)
      if (history === 'cleared DM') await archiveAgentIntegrationSession(previous!.id)
      else {
        await db.update(chatIntegrations).set({ sessionTimeout: 1 }).where(eq(chatIntegrations.id, record.id)).run()
        await db.update(chatIntegrationSessions).set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
          .where(eq(chatIntegrationSessions.id, previous!.id)).run()
      }
    }

    const original = png(1800, 1000)
    microsoft.readSized.mockResolvedValue({ size: original.length, stream: new Response(new Uint8Array(original)).body })
    microsoft.containerStatus.mockResolvedValue({ status: 'stopped' })
    // The real send route records a successful outbound message, which also enforces the session timeout.
    const live = vi.spyOn(agentIntegrationManager, 'getConnector').mockReturnValue(connector)
    try {
      const token = await getOrCreateProxyToken(record.agentSlug)
      const recipient = history === 'timed-out DM' ? { chat_id: chatId } : { user_id: user }
      const response = await xAgentChat.request('/send', { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ integration_id: record.id, ...recipient, message: '![Report](/workspace/report.png)' }) })
      expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 200, body: { chatId } })
    } finally { live.mockRestore() }
    const post = microsoft.send.mock.calls.find(call => call[2].type === 'message')
    expect(post?.slice(0, 2)).toEqual([serviceUrl, activity.conversation.id])
    expect(post?.[2].attachments).toMatchObject([{
      contentType: 'application/vnd.microsoft.teams.card.file.consent', name: 'report.png', content: { sizeInBytes: original.length },
    }])
    expect(microsoft.thread).not.toHaveBeenCalled()

    const offer = post![2].attachments[0].content.acceptContext
    const url = 'https://tenant.sharepoint.com/upload'
    const invoke = { ...activity, type: 'invoke', name: 'fileConsent/invoke', replyToId: '2000',
      value: { action: 'accept', context: offer, uploadInfo: { uploadUrl: url, contentUrl: url, uniqueId: 'item', fileType: 'png' } } }
    expect(await connector.acceptActivity({ ...invoke, from: { ...activity.from, aadObjectId: colleague } })).toEqual({ status: 403 })
    const accept = async () => {
      expect(await connector.acceptActivity(invoke)).toEqual({ status: 200 })
      return events.mock.calls.at(-1)![0]
    }
    // The recipient may press Allow before or after an ordinary message causes
    // the host to hand the lightweight outbound mapping to a runtime session.
    const earlyReceipt = history === 'thread-only DM' ? undefined : await accept()
    const outbound = await getAgentIntegrationSession(record.id, chatId)
    await connector.acceptActivity({ ...activity, id: '1002', text: 'Thanks for sending it' })
    const route = connector.resolveRoute(events.mock.calls.at(-1)![0])
    if (!('sessionReference' in route) || !route.sessionReference) throw new Error('Expected a Teams message with a reply address')
    await createAgentIntegrationSession({ integrationId: record.id, externalChatId: chatId, sessionId: crypto.randomUUID(),
      sessionReference: route.sessionReference, replacesOutboundSession: outbound!.id })
    const receipt = earlyReceipt ?? await accept()
    microsoft.readSized.mockImplementation(async () => sized(original))
    const upload = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', upload)
    await connector.handleProviderInput(receipt, { integration: record, externalId: chatId })
    expect(upload).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'PUT', body: new Uint8Array(original) }))
    expect(microsoft.edit.mock.lastCall?.[3].attachments[0]).toMatchObject({
      name: 'report.png', contentType: 'application/vnd.microsoft.teams.card.file.info',
    })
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

  it('discovers new channels on installation and posts before any session exists, across multiple teams and restarts', async () => {
    const otherTeam = '19:other@thread.tacv2'
    const otherUrl = 'https://smba.trafficmanager.net/emea/'
    const install = (id: string, name: string, url: string) => ({ ...channelActivity, type: 'installationUpdate', action: 'add',
      from: { id: 'system' }, serviceUrl: url, channelData: { tenant: { id: tenant }, team: { id, name } } })
    await Promise.all([connector.acceptActivity(install(teamId, 'Gamut', serviceUrl)), connector.acceptActivity(install(otherTeam, 'Other', otherUrl))])
    await connector.disconnect()
    connector = await open()
    microsoft.channels.mockImplementation(async (_url: string, id: string) =>
      id === teamId ? [{ id: teamId, name: null }, { id: channel, name: 'Support' }] : [{ id: otherTeam, name: null }])
    const live = vi.spyOn(agentIntegrationManager, 'getConnector').mockReturnValue(connector)
    try {
      const token = await getOrCreateProxyToken(record.agentSlug)
      const response = await xAgentChat.request('/channels', { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ integration_id: record.id }),
      })
      expect(response.status).toBe(200)
      const directory = await response.json()
      expect(directory).toMatchObject({ provider: 'teams', truncated: false })
      expect(directory.channels).toEqual(expect.arrayContaining([
        { id: teamsExternalId('channel', teamId), name: 'Gamut / General', isMember: true },
        { id: teamsExternalId('channel', channel), name: 'Gamut / Support', isMember: true },
        { id: teamsExternalId('channel', otherTeam), name: 'Other / General', isMember: true },
      ]))
    } finally { live.mockRestore() }
    expect(events).not.toHaveBeenCalled()
    expect(await getAgentIntegrationSession(record.id, teamsExternalId('channel', channel))).toBeNull()
    microsoft.channels.mockClear()
    await connector.sendMessage(teamsExternalId('channel', channel), { text: 'Proactive' })
    await connector.sendMessage(teamsExternalId('channel', otherTeam), { text: 'Other region' })
    expect(microsoft.channels).not.toHaveBeenCalled()
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, channel, expect.objectContaining({ text: 'Proactive' }))
    expect(microsoft.send).toHaveBeenCalledWith(otherUrl, otherTeam, expect.objectContaining({ text: 'Other region' }))

    microsoft.channels.mockResolvedValueOnce([{ id: teamId, name: null }, { id: channel, name: 'Customer Support' }])
      .mockResolvedValueOnce([{ id: otherTeam, name: null }])
    expect((await connector.listChatChannels()).items.some(c => c.name.endsWith('Customer Support'))).toBe(true)
  })

  it('can acknowledge a queued first message and forgets its pending address when the bot is uninstalled', async () => {
    await connector.disconnect()
    connector = await open(config, record, false)
    await connector.acceptActivity(activity)
    expect(await getAgentIntegrationSession(record.id, chatId)).toBeNull()
    await connector.acknowledgeInput(events.mock.calls[0][0])
    expect(microsoft.react).toHaveBeenCalledWith(serviceUrl, 'a:personal', '1000', '1f440_eyes', true)
    await connector.acceptActivity({ ...activity, type: 'installationUpdate', action: 'remove' })
    await expect(connector.sendMessage(chatId, { text: 'Cancelled' })).rejects.toThrow('no longer available')
  })

  it('discovers and reaches a personal conversation whose only mapped session is a thread', async () => {
    await connector.acceptActivity({ ...activity, id: '1001', channelData: { ...activity.channelData, replyChain: { id: '1000' } } })
    expect(await getAgentIntegrationSession(record.id, chatId)).toBeNull()
    expect(await connector.resolveDirectChat(user)).toBe(chatId)
    await connector.sendMessage(chatId, { text: 'New DM' })
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, 'a:personal', expect.objectContaining({ text: 'New DM' }), undefined)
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
    expect(microsoft.send).toHaveBeenCalledWith(serviceUrl, channel, expect.objectContaining({ text: 'New post' }))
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
    expect(Object.values(await savedCards()).map(entry => entry.card.kind)).toEqual(['file'])
    expect(await consumeOrCancelAwaitingInput(input)).toBe(false)
    expect(microsoft.edit).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenCalledTimes(status === 404 ? 0 : 1)
    report.mockRestore()
  })

  it('validates request, sender, scope and card id before handing a structured native answer to Gamut', async () => {
    await connector.acceptActivity(activity)
    await connector.sendUserRequestCard(chatId, { type: 'question_request', toolUseId: 'question-1',
      questions: [{ question: 'Choose', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }, { question: 'Why?' }] })
    const { token, chatId: postedChat } = microsoft.send.mock.lastCall![2].attachments[0].content.actions[0].data
    expect(postedChat).toBe(chatId)
    expect(await connector.sessionsToRecover()).toEqual([{ externalId: chatId }])
    const press = invocation(token, { chatId: postedChat, q0: '1,0', q1: 'Because' })
    expect(microsoft.send.mock.calls.at(-1)?.[2].attachments[0].content.actions[0].type).toBe('Action.Execute')
    for (const attempt of [
      { ...press, from: { ...activity.from, aadObjectId: colleague } }, { ...press, replyToId: 'other-card' },
      { ...press, conversation: { ...activity.conversation, id: 'other-chat' } }, invocation(token, { chatId: postedChat, q0: '9', q1: 'Because' }),
      invocation(token, { q0: '1,0', q1: 'Because' }), invocation(token, { chatId: thread, q0: '1,0', q1: 'Because' }),
    ]) expect(await connector.acceptActivity(attempt)).toMatchObject({ body: { statusCode: 400 } })
    expect(await connector.acceptActivity(press)).toMatchObject({ body: { statusCode: 200 } })
    expect(events).toHaveBeenCalledWith({ type: 'response', externalId: chatId, requestKind: 'input', requestId: 'question-1', value: { Choose: 'B, A', 'Why?': 'Because' } })
    await connector.deliver({ externalId: chatId } as IntegrationSessionContext, { type: 'request-resolved', requestId: 'question-1', kind: 'question', outcome: 'answered', scope: { agentSlug: 'agent' } })
    expect(await connector.sessionsToRecover()).toEqual([])
    expect(microsoft.edit.mock.calls[0][3].attachments[0].content.actions).toBeUndefined()
    expect(await connector.acceptActivity(press)).toMatchObject({ body: { statusCode: 400 } })
  })
  it.each(['allow', 'deny'] as const)('handles %s from the posted button after a restart and credential rotation, without saving a pending card', async decision => {
    await connector.acceptActivity(activity)
    await connector.sendUserRequestCard(chatId, { type: 'question_request', toolUseId: 'review:review-1:agent', questions: [{ question: 'Read this file?' }] })
    const actions = microsoft.send.mock.lastCall![2].attachments[0].content.actions
    expect(actions.map((action: { title: string }) => action.title)).toEqual(['Allow', 'Deny'])
    expect(await savedCards()).toEqual({})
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
    expect(await savedCards()).toEqual({})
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
    expect(await savedCards()).toEqual({})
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

  it('uploads only the exact bytes offered, after authenticated personal consent, then replaces the card with the actual file', async () => {
    await connector.acceptActivity(activity)
    const bytes = Buffer.from('contents')
    await connector.sendFile(chatId, bytes, 'report.txt', 'Report', { workspacePath: 'report.txt' })
    const offer = microsoft.send.mock.lastCall![2].attachments[0].content.acceptContext
    const url = 'https://gamut.sharepoint.com/up?auth=example'
    const consent = { ...activity, type: 'invoke', name: 'fileConsent/invoke', replyToId: '2000',
      value: { action: 'accept', context: offer, uploadInfo: { uploadUrl: url, contentUrl: 'https://gamut.sharepoint.com/report.txt', uniqueId: 'item', fileType: 'txt' } } }
    const upload = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', upload)
    microsoft.readSized.mockImplementation(async () => sized(bytes))
    expect(await connector.acceptActivity(consent)).toEqual({ status: 200 })
    expect(upload).not.toHaveBeenCalled()
    const receipt = events.mock.calls.at(-1)![0]
    expect(receipt).toMatchObject({ id: 'teams-file-consent:' + offer.token, payload: { kind: 'teams.file-consent' } })
    expect(await connector.handleProviderInput(receipt, { integration: record, externalId: chatId })).toBe(true)
    expect(upload).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'PUT', redirect: 'error', headers: expect.objectContaining({ 'Content-Range': 'bytes 0-7/8' }) }))
    expect(microsoft.edit.mock.calls.at(-1)?.[3].attachments[0]).toMatchObject({ contentType: 'application/vnd.microsoft.teams.card.file.info', name: 'report.txt' })
    expect(await connector.acceptActivity(consent)).toEqual({ status: 403 })
  })
  it('finishes a retried file consent after restarting without uploading twice', async () => {
    await connector.acceptActivity(activity)
    const bytes = Buffer.from('contents')
    await connector.sendFile(chatId, bytes, 'report.txt', undefined, { workspacePath: 'report.txt' })
    const offer = microsoft.send.mock.lastCall![2].attachments[0].content.acceptContext
    const url = 'https://tenant.sharepoint.com/file'
    const consent = { action: 'accept', context: offer,
      uploadInfo: { uploadUrl: url, contentUrl: url, uniqueId: 'item', fileType: 'txt' } }
    await connector.disconnect()
    connector = await open()
    const invoke = { ...activity, type: 'invoke', name: 'fileConsent/invoke', replyToId: '2000', value: consent }
    expect(await connector.acceptActivity({ ...invoke, from: { ...activity.from, aadObjectId: colleague } })).toEqual({ status: 403 })
    expect(await connector.acceptActivity(invoke)).toEqual({ status: 200 })
    const receipt = events.mock.calls.at(-1)![0]
    microsoft.readSized.mockImplementation(async () => sized(bytes))
    const upload = vi.fn().mockResolvedValue(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', upload)
    microsoft.edit.mockRejectedValueOnce(new TeamsRequestError(503))
    await expect(connector.handleProviderInput(receipt, { integration: record, externalId: chatId })).rejects.toThrow('503')
    await connector.disconnect()
    connector = await open()
    await connector.handleProviderInput(receipt, { integration: record, externalId: chatId })
    expect(upload).toHaveBeenCalledTimes(1)
    expect(microsoft.readSized).toHaveBeenCalledTimes(1)
    expect(microsoft.edit).toHaveBeenCalledTimes(2)
    expect(await savedCards()).toEqual({})
  })
  it('preserves concurrent posts and retires their offers when the chat session is archived', async () => {
    await connector.acceptActivity(activity)
    await Promise.all(['a', 'b', 'c'].map(name =>
      connector.sendFile(chatId, Buffer.from(name), name, undefined, { workspacePath: name })))
    expect(Object.keys(await savedCards())).toHaveLength(3)
    const offer = microsoft.send.mock.lastCall![2].attachments[0].content.acceptContext
    await db.update(chatIntegrationSessions).set({ archivedAt: new Date() })
      .where(eq(chatIntegrationSessions.externalChatId, chatId)).run()
    const invoke = { ...activity, type: 'invoke', name: 'fileConsent/invoke', value: { action: 'decline', context: offer } }
    expect(await connector.acceptActivity(invoke)).toEqual({ status: 403 })
  })
  it('invalidates outstanding OneDrive consent when the bot is removed, including after reinstallation', async () => {
    await connector.acceptActivity(activity)
    await connector.sendFile(chatId, Buffer.from('a'), 'a.txt', undefined, { workspacePath: 'a.txt' })
    const offer = microsoft.send.mock.lastCall![2].attachments[0].content.acceptContext
    await connector.acceptActivity({ ...activity, type: 'installationUpdate', action: 'remove' })
    await connector.acceptActivity({ ...activity, id: 'reinstalled', text: 'Hello again' })
    const invoke = { ...activity, type: 'invoke', name: 'fileConsent/invoke', value: { action: 'decline', context: offer } }
    expect(await connector.acceptActivity(invoke)).toEqual({ status: 403 })
    expect(await savedCards()).toEqual({})
  })
  it('consumes a changed workspace file without sending its new contents or starting an agent turn', async () => {
    await connector.acceptActivity(activity)
    await connector.sendFile(chatId, Buffer.from('offered'), 'report.txt', undefined, { workspacePath: 'report.txt' })
    const offer = microsoft.send.mock.lastCall![2].attachments[0].content.acceptContext
    const url = 'https://tenant.sharepoint.com/file'
    const consent = { action: 'accept', context: offer, uploadInfo: { uploadUrl: url, contentUrl: url, uniqueId: 'item', fileType: 'txt' } }
    expect(await connector.acceptActivity({ ...activity, type: 'invoke', name: 'fileConsent/invoke', value: consent })).toEqual({ status: 200 })
    microsoft.readSized.mockImplementation(async () => sized(Buffer.from('different')))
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
    const offer = microsoft.send.mock.lastCall![2].attachments[0].content.acceptContext
    const result = await connector.acceptActivity({ ...activity, type: 'invoke', name: 'fileConsent/invoke', replyToId: '2000', value: { action: 'decline', context: offer } })
    expect(result).toEqual({ status: 200 })
    await connector.handleProviderInput(events.mock.calls.at(-1)![0], { integration: record, externalId: chatId })
    expect(microsoft.readSized).not.toHaveBeenCalled()
    expect(await savedCards()).toEqual({})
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
    const { token } = microsoft.thread.mock.lastCall![5].attachments[0].content.actions[0].data
    expect((await savedCards(thread))[token].respondentId).toBe(colleague)
    const press = { ...invocation(token, { chatId: thread, q0: 'Yes' }), conversation: channelActivity.conversation, channelData: channelActivity.channelData }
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
