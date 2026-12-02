// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { chatIntegrations } from '../db/schema'
import { TeamsFactoryRelays } from './teams-factory-relay'
import { TeamsFactoryInstance } from './teams-factory-lifecycle'
import { factoryLifecycleSchema, type FactoryIdentity } from './teams-factory-schema'
import type { RelayConsumer } from '../webhook-relay'

let storage: TestDatabase
vi.mock('../db', () => ({ get db() { return storage.db } }))
beforeEach(async () => { storage = await createTestDatabase() })
afterEach(async () => { await storage.close() })

it('routes a shared callback to each identity and disables only the addressed Teams workload', async () => {
  const tenantId = crypto.randomUUID()
  const blueprintId = crypto.randomUUID()
  const first = { tenantId, blueprintId, agentUserId: crypto.randomUUID(), agentClientId: crypto.randomUUID(), agentPrincipalId: crypto.randomUUID() }
  const second = { ...first, agentUserId: crypto.randomUUID(), agentClientId: crypto.randomUUID(), agentPrincipalId: crypto.randomUUID() }
  const relay = { endpointId: 'whep_factory', scope: 'local', url: 'https://example.com/v1/hooks/whep_factory' }
  const handle = { dispose: vi.fn(), retryNow: vi.fn(), update: vi.fn() }
  let consumer!: RelayConsumer
  const register = vi.fn((registration: RelayConsumer) => { consumer = registration; return handle })
  const relays = new TeamsFactoryRelays(() => ({ register }))
  const open = async (identity: FactoryIdentity) => {
    const id = identity.agentUserId
    const config = JSON.stringify({ factory: identity, provisionedApp: { roundTripVerified: false } })
    await storage.db.insert(chatIntegrations).values({ id, agentSlug: id, provider: 'teams', config, createdAt: new Date(), updatedAt: new Date() }).run()
    const instance = new TeamsFactoryInstance(id, identity)
    const attachment = relays.attach(relay, { identity, accept: async raw => {
      const lifecycle = factoryLifecycleSchema.safeParse(raw)
      if (lifecycle.success) return await instance.lifecycle(lifecycle.data) ? 'accepted' : 'discard'
      const status = await instance.inboundStatus()
      return status === 'rejected' ? 'discard' : status ?? 'accepted'
    } })
    return { instance, attachment }
  }
  const deliver = async (body: unknown) => {
    const id = crypto.randomUUID()
    const result = await consumer.accept([{ id, endpointId: relay.endpointId, type: 'CUSTOM_WEBHOOK', createdAt: new Date().toISOString(),
      payload: { kind: 'event', verified: true, verification_algorithm: 'microsoft-teams', body: JSON.stringify(body) } }])
    return typeof result === 'string' ? result : result.get(id)
  }
  const message = (id: FactoryIdentity) => ({ type: 'message', recipient: { tenantId, agenticAppBlueprintId: blueprintId,
    agenticUserId: id.agentUserId, agenticAppId: id.agentClientId } })
  const lifecycle = (id: FactoryIdentity, valueType: string) => ({ type: 'event', name: 'agentLifecycle', valueType,
    value: { tenantId, agenticUserId: id.agentUserId, agentIdentityBlueprintId: blueprintId, workloadName: 'Teams', workloadOnboardingState: 'succeeded' } })
  const alpha = await open(first)
  expect(await deliver(lifecycle(second, 'AgenticUserWorkloadOnboardingUpdated'))).toBe('retry')
  const beta = await open(second)
  expect(register).toHaveBeenCalledTimes(1)
  expect(await deliver(message(first))).toBe('retry')
  for (const identity of [first, second]) expect(await deliver(lifecycle(identity, 'AgenticUserWorkloadOnboardingUpdated'))).toBe('accepted')
  expect(await deliver(message(first))).toBe('accepted')
  expect(await deliver(message({ ...first, agentClientId: second.agentClientId }))).toBe('discard')
  expect(await deliver(lifecycle(first, 'AgenticUserDisabled'))).toBe('accepted')
  await expect(alpha.instance.assertCanSend()).rejects.toThrow('not enabled')
  await expect(beta.instance.assertCanSend()).resolves.toBeUndefined()
  expect(await deliver(message(second))).toBe('accepted')
  const record = await storage.db.select().from(chatIntegrations).where(eq(chatIntegrations.id, first.agentUserId)).get()
  expect(z.object({ provisionedApp: z.object({ workloadStatus: z.string(), roundTripVerified: z.boolean() }) }).parse(JSON.parse(record!.config)).provisionedApp)
    .toEqual({ workloadStatus: 'disabled', roundTripVerified: false })
  alpha.attachment.detach()
  expect(handle.dispose).not.toHaveBeenCalled()
  beta.attachment.detach()
  expect(handle.dispose).toHaveBeenCalledTimes(1)
})
