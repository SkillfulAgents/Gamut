// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { chatIntegrations, integrationDeliveries } from '@shared/lib/db/schema'
import { createFakeWebhookRelay } from '@shared/lib/webhook-relay/testing/fake-webhook-relay'
import { IntegrationRelays } from '@shared/lib/agent-integrations/relay-transport'
import { deliveryStore } from '@shared/lib/agent-integrations/delivery-store'
import { teamsConfigSchema } from '@shared/lib/chat-integrations/config-schema'
import { toPublicChatIntegration } from '@shared/lib/chat-integrations/public'
import { createAgentIntegration, DuplicateIntegrationIdentityError, getAgentIntegration } from '@shared/lib/services/agent-integration-service'
import { TeamsConnector } from '@shared/lib/chat-integrations/teams-connector'
import { upgradeTeamsWebhook } from './teams-webhooks'
import { getWebhookRelay } from '../webhook-relay'

const binding = { endpointId: 'whep_test', scope: 'local', url: 'https://platform.test/v1/hooks/whep_test' }
const config = teamsConfigSchema.parse({
  tenantId: '9fde1600-3645-41fc-a87d-fc0083bcdf75', appId: 'a03cd25e-8578-4dae-a664-dd7706848807',
  clientSecret: 'test-only-password', relay: binding,
})
const activity = {
  type: 'message', channelId: 'msteams', serviceUrl: 'https://smba.trafficmanager.net/emea/',
  conversation: { id: 'chat', tenantId: config.tenantId }, recipient: { id: `28:${config.appId}` },
}
let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
beforeEach(async () => { handle = await createTestDatabase() })
afterEach(async () => { await handle.close(); vi.restoreAllMocks() })

it('keeps two agents separate, prevents duplicate app registrations, and withholds credentials from public rows', async () => {
  await createAgentIntegration({ agentSlug: 'first', provider: 'teams', config })
  await expect(createAgentIntegration({ agentSlug: 'second', provider: 'teams', config: { ...config, clientSecret: 'another-secret' } })).rejects.toThrow(DuplicateIntegrationIdentityError)
  const secondApp = '862b385b-1ef4-494b-8119-a7d045ebaded'
  await createAgentIntegration({ agentSlug: 'second', provider: 'teams', config: { ...config, appId: secondApp } })
  const rows = await handle.db.select().from(chatIntegrations).all()
  expect(rows).toHaveLength(2)
  const safe = toPublicChatIntegration(rows[0])
  expect(safe.teams).toEqual({ tenantId: config.tenantId, appId: config.appId, deliveryMode: 'https', messagingEndpoint: binding.url })
  expect(JSON.stringify(safe)).not.toContain(config.clientSecret)
})

it.each(['direct', 'gateway'] as const)('upgrades the %s preview callback in place and displays the shared relay URL', async previous => {
  const preview = { ...config, relay: previous === 'gateway' ? binding : undefined, messagingEndpoint: 'https://old-gamut.test/callback' }
  const id = await createAgentIntegration({ provider: 'teams', agentSlug: 'first', config: preview })
  const row = (await getAgentIntegration(id))!
  expect(toPublicChatIntegration(row).teams?.messagingEndpoint).toBeUndefined()
  const endpoint = { id: binding.endpointId, url: binding.url, name: 'Teams', status: 'active' }
  const update = vi.spyOn(getWebhookRelay(), 'updateEndpoint').mockResolvedValue(endpoint)
  const create = vi.spyOn(getWebhookRelay(), 'createEndpoint').mockResolvedValue(endpoint)
  const upgraded = await upgradeTeamsWebhook(row, preview)
  expect(upgraded.messagingEndpoint).toBeUndefined()
  expect(upgraded.relay?.url).toEqual(binding.url)
  const verification = { algorithm: 'microsoft-teams', app_id: config.appId, tenant_id: config.tenantId }
  if (previous === 'gateway') {
    expect(update).toHaveBeenCalledExactlyOnceWith(binding.scope, binding.endpointId, { verification })
    expect(create).not.toHaveBeenCalled()
  } else {
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.any(String), { name: 'Microsoft Teams integration for first', verification })
    expect(update).not.toHaveBeenCalled()
  }
  const current = (await getAgentIntegration(id))!
  expect(toPublicChatIntegration(current).teams?.messagingEndpoint).toBe(binding.url)
  expect(await upgradeTeamsWebhook(current, upgraded)).toEqual(upgraded)
  expect(update.mock.calls.length + create.mock.calls.length).toBe(1)
})

it('retains a verified activity while the private host is detached and durably accepts it once across reconnects', async () => {
  const relay = createFakeWebhookRelay()
  const relays = new IntegrationRelays(() => relay)
  const id = await createAgentIntegration({ provider: 'teams', agentSlug: 'private', config })
  const record = (await getAgentIntegration(id))!
  async function connect() {
    const connector = new TeamsConnector(config, undefined, record)
    connector.bindHost({ relay: relays.hostFor(id), session: async () => undefined })
    connector.onEvent(event => event.type === 'input' ? deliveryStore.accept(id, event, connector.resolveRoute(event)) : undefined)
    await connector.connect()
    return connector
  }
  const received = {
    ...activity, id: 'msg', text: 'Hello', from: { id: '29:user', aadObjectId: '7f06ce0d-36b4-4840-aaa8-275efcc28388' },
    conversation: { ...activity.conversation, conversationType: 'personal' },
  }
  const event = {
    id: 'delivery', endpointId: binding.endpointId, type: 'CUSTOM_WEBHOOK', createdAt: new Date().toISOString(),
    payload: { kind: 'event', verified: true, verification_algorithm: 'microsoft-teams', body_encoding: 'utf8', body: JSON.stringify(received) },
  }
  const consume = async (payload: unknown = event.payload, endpointId = binding.endpointId) => (await relay.deliver(`integration:${id}`, [{ ...event, endpointId, payload }])).get(event.id)
  const first = await connect()
  await first.disconnect()
  expect(await consume()).toBe('retry')
  const second = await connect()
  expect(await consume({ ...event.payload, verified: false })).toBe('discard')
  expect(await consume({ ...event.payload, verification_algorithm: undefined })).toBe('discard')
  expect(await consume({ ...event.payload, verification_algorithm: 'hmac-sha256' })).toBe('discard')
  expect(await consume({ ...event.payload, body: JSON.stringify({ ...received, recipient: { id: config.tenantId } }) })).toBe('discard')
  expect(await consume(event.payload, 'whep_elsewhere')).toBe('discard')
  expect(await consume()).toBe('accepted')
  await second.disconnect()
  const third = await connect()
  expect(await consume()).toBe('duplicate')
  expect(await handle.db.select().from(integrationDeliveries).all()).toHaveLength(1)
  await third.disconnect()
})
