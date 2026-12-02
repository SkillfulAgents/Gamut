import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'
import { TeamsApi } from './teams-api'
import { teamsConfigSchema, mergeChatIntegrationConfig } from './config-schema'
import { chatProviderSetup } from './setup'
import { prepareIntegrationSetup } from '../agent-integrations/setup'
import * as relayTransport from '../agent-integrations/relay-transport'

const config = teamsConfigSchema.parse({
  tenantId: '1a28ec10-35ca-4964-bd12-c23707e227ae',
  appId: '71722748-68a4-41d1-9fea-dfd68df19bf7',
  clientSecret: 'unit-test-secret',
})
const serviceUrl = 'https://smba.trafficmanager.net/amer/'
const activity = {
  channelId: 'msteams', serviceUrl, conversation: { tenantId: config.tenantId },
  recipient: { id: `28:${config.appId}` }, channelData: { tenant: { id: config.tenantId } },
}
const context = { agentSlug: 'agent', callbackUrl: 'https://host.test/callback' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('uses single-tenant client credentials, caches a token per bot, and never exposes an authentication error body', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ token_type: 'Bearer', access_token: 'bot-token', expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ error_description: 'sensitive-detail' }, { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  const api = new TeamsApi(config)
  await Promise.all([api.checkCredentials(), api.checkCredentials()])
  await api.checkCredentials()
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, options] = fetch.mock.calls[0]
  expect(url).toBe(`https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`)
  expect(Object.fromEntries(options!.body as URLSearchParams)).toEqual({
    client_id: config.appId, client_secret: config.clientSecret, grant_type: 'client_credentials', scope: 'https://api.botframework.com/.default',
  })
  await expect(new TeamsApi(config).checkCredentials()).rejects.toThrow('Microsoft token request failed (HTTP 401)')
})

it('only sends an inline image token to the Teams attachment endpoint', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ token_type: 'Bearer', access_token: 'image-token', expires_in: 7200 }))
    .mockResolvedValueOnce(new Response('image body'))
  vi.stubGlobal('fetch', fetch)
  const api = new TeamsApi(config)
  await expect(api.fetchInlineImage('https://unrelated.example/amer/v3/attachments/id/views/original')).rejects.toThrow()
  await expect(api.fetchInlineImage(serviceUrl + 'other')).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
  const url = serviceUrl + 'v3/attachments/imageid/views/original'
  expect(await (await api.fetchInlineImage(url)).text()).toBe('image body')
  expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ headers: { Authorization: 'Bearer image-token' }, redirect: 'error' }))
})

it('supplies the SDK token for messages, thread replies, updates, typing and reactions and restricts the destination', async () => {
  type Axios = typeof import('axios').default
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@microsoft/teams.common'))
  const axios = sdkRequire('axios') as Axios
  const http = vi.fn<import('axios').AxiosAdapter>().mockImplementation(async req => ({
    config: req, headers: {}, data: req.data?.includes('"typing"') ? '' : { id: 'message-1' }, status: 200, statusText: 'OK',
  }))
  const original = axios.defaults.adapter
  axios.defaults.adapter = http
  try {
    const token = Promise.withResolvers<Response>()
    const fetch = vi.fn(() => token.promise)
    vi.stubGlobal('fetch', fetch)
    const api = new TeamsApi(config)
    const msg = { type: 'message', text: 'hello' }
    // The reply can share an outstanding token refresh with typing. Stopping typing
    // before authentication finishes must keep that pulse off the wire.
    const controller = new AbortController()
    const typing = api.sendActivity(serviceUrl, 'c', { type: 'typing' }, undefined, controller.signal)
    const reply = api.sendActivity(serviceUrl, 'c', msg)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    controller.abort()
    token.resolve(Response.json({ token_type: 'Bearer', access_token: 'bot-token', expires_in: 3600 }))
    await expect(typing).rejects.toThrow()
    await expect(reply).resolves.toBe('message-1')
    expect(http).toHaveBeenCalledTimes(1)
    await expect(api.sendActivity(serviceUrl, 'c', { type: 'typing' })).resolves.toBe('')
    await api.sendActivity(serviceUrl, 'c', msg, 'original')
    await api.sendThreadActivity(serviceUrl, 'c', 'original', 'wire-id', 'channel', msg)
    await api.updateActivity(serviceUrl, 'c', 'm', msg)
    await api.deleteActivity(serviceUrl, 'c', 'm')
    await api.setReaction(serviceUrl, 'c', 'm', 'like', true)
    await api.setReaction(serviceUrl, 'c', 'm', 'like', false)
    const requests = http.mock.calls.map(([request]) => request)
    expect(requests.map(r => r.method)).toEqual(['post', 'post', 'post', 'post', 'put', 'delete', 'put', 'delete'])
    expect(JSON.parse(requests[2].data)).toMatchObject({ replyToId: 'original', from: { id: activity.recipient.id }, conversation: { id: 'c', tenantId: config.tenantId } })
    expect(requests[3].url).toMatch(/\/replyChains\/original$/)
    expect(requests.at(-1)?.url).toContain('/v3/conversations/c/activities/m/reactions/like')
    for (const r of requests) {
      expect(r.headers.get('authorization')).toBe('Bearer bot-token')
      expect(r.maxRedirects).toBe(0)
    }
    await expect(api.sendActivity('https://unrelated.example', 'c', msg)).rejects.toThrow('Unrecognized')
    expect(http).toHaveBeenCalledTimes(8)
    http.mockRejectedValueOnce({ response: { status: 404 } })
    await expect(api.sendThreadActivity(serviceUrl, 'c', 'original', 'wire-id', 'channel', msg)).resolves.toBe('message-1')
    expect(http.mock.calls.at(-1)?.[0].url).toContain('/v3/conversations/wire-id/activities')
    http.mockRejectedValueOnce({ response: { status: 404 } })
    await expect(api.sendThreadActivity(serviceUrl, 'c', 'original', 'wire-id', 'personal', msg)).rejects.toThrow('404')
    const result = (data: unknown) => ({ config: requests[0], headers: {}, data, status: 200, statusText: 'OK' })
    http.mockResolvedValueOnce(result({ conversations: [{ id: '19:general', name: null }] }))
    expect(await api.listChannels(serviceUrl, '19:general')).toEqual([{ id: '19:general', name: null }])
    expect(http.mock.calls.at(-1)?.[0].url).toContain('/v3/teams/19%3Ageneral/conversations')

    await expect(api.startChannelPost(serviceUrl, '19:general', msg)).resolves.toBe('message-1')
    expect(http.mock.calls.at(-1)?.[0].url).toContain('/v3/conversations/19%3Ageneral/activities')
    http.mockRejectedValueOnce({ response: { status: 404 } })
      .mockResolvedValueOnce(result({ id: '19:general;messageid=123', activityId: '123' }))
    await expect(api.startChannelPost(serviceUrl, '19:general', msg)).resolves.toBe('123')
    const classic = http.mock.calls.at(-1)![0]
    expect(classic.url).toMatch(/\/v3\/conversations$/)
    expect(JSON.parse(classic.data)).toMatchObject({ isGroup: true, tenantId: config.tenantId,
      channelData: { channel: { id: '19:general' } }, activity: msg })
    http.mockClear().mockRejectedValueOnce({ response: { status: 503 } })
    await expect(api.startChannelPost(serviceUrl, '19:general', msg)).rejects.toThrow('503')
    expect(http).toHaveBeenCalledTimes(1)
  } finally {
    axios.defaults.adapter = original
  }
})

it('always provisions a bot-bound relay endpoint for HTTPS and keeps caller-supplied delivery config out', async () => {
  vi.stubEnv('HOST_PUBLIC_URL', 'https://gamut.example')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ token_type: 'Bearer', access_token: 'bot-token', expires_in: 3600 })))
  const binding = { endpointId: 'whep_test', scope: 'local', url: 'https://platform.example/v1/hooks/whep_test' }
  const create = vi.spyOn(relayTransport, 'provisionIntegrationRelay').mockResolvedValue(binding)
  const release = vi.spyOn(relayTransport, 'disableIntegrationRelay').mockResolvedValue(undefined)
  const foreignBinding = { ...binding, endpointId: 'whep_foreign', url: 'https://elsewhere.example/v1/hooks/whep_foreign' }
  const input = { ...config, messagingEndpoint: foreignBinding.url, relay: foreignBinding }
  const prepared = await prepareIntegrationSetup('teams', input, context)
  expect(create).toHaveBeenCalledExactlyOnceWith(expect.any(String), undefined, {
    algorithm: 'microsoft-teams', app_id: config.appId, tenant_id: config.tenantId,
  })
  expect(prepared.config).toEqual({ ...config, relay: binding })
  expect(mergeChatIntegrationConfig('teams', JSON.stringify(prepared.config),
    { relay: foreignBinding, messagingEndpoint: foreignBinding.url })).toEqual(prepared.config)
  expect(mergeChatIntegrationConfig('teams', JSON.stringify(prepared.config), { clientSecret: '••••' })).toEqual(prepared.config)
  expect(mergeChatIntegrationConfig('teams', JSON.stringify(prepared.config), { clientSecret: 'rotated' })).toEqual({ ...prepared.config, clientSecret: 'rotated' })
  expect(() => mergeChatIntegrationConfig('teams', JSON.stringify(prepared.config), { tenantId: config.appId })).toThrow()
  await prepared.release()
  expect(release).toHaveBeenCalledExactlyOnceWith(binding)
  const setup = chatProviderSetup('teams', teamsConfigSchema)
  await expect(setup.prepare({ ...input, deliveryMode: 'socket' }, context)).resolves.toEqual({ config: { ...config, deliveryMode: 'socket' } })
  expect(create).toHaveBeenCalledTimes(1)
})
