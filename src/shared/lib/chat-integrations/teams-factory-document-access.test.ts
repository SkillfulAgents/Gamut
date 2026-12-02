// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { configureBlueprint, TeamsFactorySender } from './teams-factory-blueprint'
import { provisionIntegrationRelay } from '../agent-integrations/relay-transport'
import { factoryProvisioner, factoryCredentialsSchema } from '../team-directory/providers/microsoft-factory'

const sdk = vi.hoisted(() => ({ getAgenticUserToken: vi.fn() }))
vi.mock('@microsoft/teams.apps/dist/index.js', () => ({ App: class { tokenProvider = sdk } }))
vi.mock('../agent-integrations/relay-transport', () => ({ provisionIntegrationRelay: vi.fn(), disableIntegrationRelay: vi.fn() }))
let storage: TestDatabase
vi.mock('../db', () => ({ get db() { return storage.db } }))
beforeEach(async () => {
  storage = await createTestDatabase()
  sdk.getAgenticUserToken.mockReset().mockResolvedValue('user-token')
  vi.mocked(provisionIntegrationRelay).mockResolvedValue({ endpointId: 'whep_fixture', scope: 'local', url: 'https://example.com/whep_fixture' })
})
afterEach(async () => { await storage.close() })

it('persists file access for this blueprint and requests its scope only for the addressed agent’s document', async () => {
  const identity = { tenantId: crypto.randomUUID(), blueprintId: crypto.randomUUID(), agentClientId: crypto.randomUUID(),
    agentUserId: crypto.randomUUID(), agentPrincipalId: crypto.randomUUID() }
  const secret = { clientSecret: 'unit-test-only' }
  const sender = new TeamsFactorySender(identity)
  const configure = (enabled: boolean) => configureBlueprint(identity, secret, enabled)
  const label = 'Read files shared in Teams'
  const credentials = factoryCredentialsSchema.parse({ ...identity, ...secret, clientId: crypto.randomUUID(), sponsorId: crypto.randomUUID(),
    mode: 'factory', domain: 'example.org', usageLocation: 'US', accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 60_000 })
  const details = (state?: 'on' | 'off') => factoryProvisioner({ ...credentials, readSharedFiles: state }).details!()
  await configure(false)
  expect((await details()).fieldValues).toEqual({ readSharedFiles: 'off' })
  await expect(sender.token('files')).rejects.toThrow('Reading shared documents is off')
  expect(sdk.getAgenticUserToken).not.toHaveBeenCalled()
  await sender.token()
  expect(sdk.getAgenticUserToken).toHaveBeenLastCalledWith(undefined, identity.agentClientId, identity.agentUserId, identity.tenantId)
  await configure(true)
  expect((await details('on')).values).toContainEqual({ label, value: 'On' })
  await new TeamsFactorySender(identity).token('files')
  expect(sdk.getAgenticUserToken).toHaveBeenLastCalledWith('https://graph.microsoft.com/Files.Read.All', identity.agentClientId, identity.agentUserId, identity.tenantId)
  sdk.getAgenticUserToken.mockRejectedValueOnce(new Error('private issuer detail'))
  await expect(sender.token('files')).rejects.toThrow('delegated Files.Read.All grant')
  await configure(false)
  expect((await details('off')).values).toContainEqual({ label, value: 'Off' })
  await expect(sender.token('files')).rejects.toThrow('Reading shared documents is off')
  expect(sdk.getAgenticUserToken).toHaveBeenCalledTimes(3)
  expect(provisionIntegrationRelay).toHaveBeenCalledTimes(1)
})
