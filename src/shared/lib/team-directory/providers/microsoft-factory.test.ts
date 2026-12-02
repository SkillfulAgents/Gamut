import { afterEach, describe, expect, it, vi } from 'vitest'
import { strFromU8, unzipSync } from 'fflate'
import { availableFactorySeats, factoryAuthorization, factoryProvisioner, renewFactory } from './microsoft-factory'
import * as blueprints from '../../chat-integrations/teams-factory-blueprint'
import { microsoftAppProvisioning } from './microsoft-provisioning'
import { microsoftAgentApps } from './microsoft-agent-apps'
import { createFactoryAgent, factoryOperationPath } from './microsoft-factory-create'
import { teamsFactoryPackage } from '../../chat-integrations/teams-factory-package'
import { factoryPackageIcons } from '../../chat-integrations/teams-factory-icons'
import { factoryAddress } from '../../chat-integrations/teams-factory-relay'
import { canMessageAsFactory, updateFactoryState } from '../../chat-integrations/teams-factory-lifecycle'
import { factoryLifecycleSchema, factoryStateSchema } from '../../chat-integrations/teams-factory-schema'

const tenantId = '1438446a-2822-4713-8f42-dd66b6b2ebdf'
const blueprintId = 'b277f82a-7524-4616-95a3-942a6f63fc4b'
const sponsor = '191a0e85-41a4-447d-977c-c1e235156d87'
const agentUserId = '06c3e131-166e-4d29-b97f-af07bb6dc289'
const agentClientId = 'b7bdfd4a-642c-4637-9d3e-51ca0a9bf657'
const principal = '2e2463b4-a779-4f42-bbee-26f73231d8e8'
const setup = { tenantId, blueprintId, sponsorId: sponsor, domain: 'gamut.example', usageLocation: 'US' }
const path = "/beta/aiTeammateManagement/lifecycleOperations('create_1234')"
function journal() {
  return { id: '24a8fe95-4a76-4f63-b91f-3927109bdefd', record: {} as Record<string, unknown>,
    async save(record: Record<string, unknown>) { this.record = record } }
}
const directory = { id: 'd', tenantId, credentials: { tenantId, clientId: blueprintId, clientSecret: 'directory' } }
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Microsoft Agent Factory provisioning', () => {
  it('authorizes a delegated creator in the directory tenant and refreshes that grant separately from catalog publication', async () => {
    const redirect = 'https://gamut.example/callback'
    const start = await factoryAuthorization.authorize({ ...setup, mode: 'factory', blueprintSecret: 'blueprint' }, directory, redirect)
    const url = new URL(start.url)
    expect(url.pathname).toBe('/' + tenantId + '/oauth2/v2.0/authorize')
    const scopes = url.searchParams.get('scope')!.split(' ')
    expect(scopes).toContain('https://graph.microsoft.com/AgentIdUser.ReadWrite.IdentityParentedBy')
    expect(scopes).not.toContain('https://graph.microsoft.com/AppCatalog.ReadWrite.All')
    expect(scopes).not.toContain('https://graph.microsoft.com/AgentIdentity.DeleteRestore.All')
    const expired = { ...directory.credentials, ...setup, mode: 'factory' as const, accessToken: 'expired', refreshToken: 'creator-refresh', expiresAt: 0 }
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'new-access', expires_in: 3600, scope: scopes.join(' ') }))
    vi.stubGlobal('fetch', fetcher)
    expect(await renewFactory(expired)).toMatchObject({ refreshToken: expired.refreshToken, accessToken: 'new-access' })
    const body = (fetcher.mock.calls[0][1] as RequestInit).body as URLSearchParams
    expect(body.get('grant_type')).toBe('refresh_token')
    expect(body.get('refresh_token')).toBe('creator-refresh')
    const traditional = { ...directory.credentials, subscriptionId: tenantId, resourceGroup: 'test', publicationMode: 'direct' as const,
      accessToken: 'catalog', refreshToken: 'catalog-refresh', expiresAt: Date.now() + 3600_000 }
    const result = microsoftAgentApps.retainPrevious!({ mode: 'traditional', traditional }, { mode: 'factory', factory: expired })
    expect(result.factory?.refreshToken).toBe('creator-refresh')
    expect(result.traditional?.refreshToken).toBe('catalog-refresh')
  })
  it('forwards a catalog app’s publication receipt after switching to Agent Factory', async () => {
    const traditional = { ...directory.credentials, subscriptionId: tenantId, resourceGroup: 'test', publicationMode: 'direct' as const,
      accessToken: 'catalog', refreshToken: 'catalog-refresh', expiresAt: Date.now() + 3600_000 }
    const factory = { ...directory.credentials, ...setup, mode: 'factory' as const, accessToken: 'creator', refreshToken: 'creator-refresh', expiresAt: Date.now() + 3600_000 }
    const getPublicationStatus = vi.fn().mockResolvedValue('submitted')
    const deleteApp = vi.fn().mockResolvedValue(undefined)
    const original = microsoftAppProvisioning.open(traditional)
    vi.spyOn(microsoftAppProvisioning, 'open').mockReturnValue({ ...original, getPublicationStatus, deleteApp })
    const provisioner = microsoftAgentApps.open({ mode: 'factory', traditional, factory })
    const app = { kind: 'traditional' }
    await expect(provisioner.getPublicationStatus!(app, 'submitted')).resolves.toBe('submitted')
    await provisioner.deleteApp(app, 'submitted')
    expect(getPublicationStatus).toHaveBeenCalledWith(app, 'submitted')
    expect(deleteApp).toHaveBeenCalledWith(app, 'submitted')
  })
  it('soft-deletes the bound Agentic User as its parent blueprint', async () => {
    vi.spyOn(blueprints, 'factoryManagementToken').mockResolvedValue('parent-blueprint')
    const credentials = { ...setup, clientId: blueprintId, clientSecret: 'directory', mode: 'factory' as const,
      accessToken: 'creator', refreshToken: 'refresh', expiresAt: Date.now() + 3600_000 }
    const record = { ...setup, kind: 'factory', upn: 'one@gamut.example', displayName: 'Agent', stage: 'created',
      identity: { tenantId, blueprintId, agentUserId, agentClientId, agentPrincipalId: principal } }
    const calls = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', calls)
    await factoryProvisioner(credentials).deleteApp(record)
    expect(calls).toHaveBeenCalledOnce()
    expect(String(calls.mock.calls[0][0])).toBe('https://graph.microsoft.com/v1.0/users/microsoft.graph.agentUser/' + agentUserId)
    expect(calls.mock.calls[0][1].method).toBe('DELETE')
  })
  it('uses the creator grant for licensed agent creation without minting an application-only token', async () => {
    const relay = { url: 'https://relay.example/hooks/one', endpointId: 'one', scope: 'local', managedBy: 'directory' as const }
    const shared = vi.spyOn(blueprints, 'factoryRelay').mockResolvedValue(relay)
    const operation = journal()
    const create = factoryProvisioner({ ...setup, mode: 'factory', clientId: blueprintId, clientSecret: 'sealed-directory-secret',
      accessToken: 'signed-in-creator', refreshToken: 'creator-renewal', expiresAt: Date.now() + 3600_000 })
    const response = vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input)
      expect(url.origin).toBe('https://graph.microsoft.com')
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer signed-in-creator')
      if (url.pathname.endsWith('/subscribedSkus')) {
        return Response.json({ value: ['9a18296a-025f-4e37-9ffa-30bf8d1ce775', '304b93a3-b1f1-427f-aa02-da21e7c7d675'].map(skuId =>
          ({ skuId, capabilityStatus: 'Enabled', prepaidUnits: { enabled: 2 }, consumedUnits: 0 })) })
      }
      if (url.pathname.endsWith('/aiTeammates')) return new Response(null, { status: 202, headers: { Location: path, 'Retry-After': '0' } })
      if (url.pathname.includes('lifecycleOperations')) return Response.json({ status: 'succeeded' })
      if (url.pathname.includes('/users/')) return Response.json({ id: agentUserId, userPrincipalName: operation.record.upn, identityParentId: principal })
      return Response.json({ id: principal, appId: agentClientId, agentIdentityBlueprintId: blueprintId })
    })
    vi.stubGlobal('fetch', response)
    try {
      expect(await create.createApp({ name: 'Helper', webhookUrl: relay.url, redirectUrl: 'https://gamut.example/callback', operation }))
        .toMatchObject({ workloadStatus: 'onboarding', config: { factory: { agentClientId, agentUserId } } })
      expect(response).toHaveBeenCalledTimes(5)
    } finally { shared.mockRestore() }
  })
  it('resumes the accepted operation after a retry and resolves the user, principal and client as distinct identities', async () => {
    const saved = journal()
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 202, headers: { Location: path, 'Retry-After': '120' } }))
    vi.stubGlobal('fetch', fetcher)
    await expect(createFactoryAgent(setup, 'Helper', 'access', saved)).rejects.toThrow('same operation')
    expect(saved.record.stage).toBe('polling')
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ upn: saved.record.upn, displayName: 'Helper', usageLocation: 'US',
      agentIdentityBlueprintId: blueprintId, sponsorUserIds: [sponsor] })
    saved.record.nextPollAt = 0
    fetcher.mockResolvedValueOnce(Response.json({ status: 'succeeded' }))
      .mockResolvedValueOnce(Response.json({ id: agentUserId, userPrincipalName: saved.record.upn, identityParentId: principal }))
      .mockResolvedValueOnce(Response.json({ id: principal, appId: agentClientId, agentIdentityBlueprintId: blueprintId }))
    const app = await createFactoryAgent(setup, 'Renamed', 'access', saved)
    expect(app.identity).toEqual({ tenantId, blueprintId, agentUserId, agentClientId, agentPrincipalId: principal })
    await createFactoryAgent(setup, 'Renamed', 'access', saved)
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
  it('recovers an uncertain submit by its original UPN without sending a second create', async () => {
    const saved = journal()
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('connection closed'))
    vi.stubGlobal('fetch', fetcher)
    await expect(createFactoryAgent(setup, 'Helper', 'access', saved)).rejects.toThrow('connection closed')
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'Request_ResourceNotFound' } }, { status: 404 }))
    await expect(createFactoryAgent(setup, 'Helper', 'access', saved)).rejects.toThrow(String(saved.record.upn))
    expect(saved.record.stage).toBe('submitting')
    expect(saved.record.upn).toMatch(/-agent@/)
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
  })
  it('identifies a missing provisioning configuration and keeps the original account name on retry', async () => {
    const saved = journal()
    const rejected = () => Response.json({ error: { code: 'Forbidden', message: `Agent blueprint '${blueprintId}' configuration not found.` } }, { status: 403, headers: { 'request-id': principal } })
    const fetcher = vi.fn().mockResolvedValueOnce(rejected()).mockResolvedValueOnce(rejected())
    vi.stubGlobal('fetch', fetcher)
    await expect(createFactoryAgent(setup, 'Helper', 'access', saved)).rejects.toThrow('activated for the signed-in creator')
    expect(saved.record.stage).toBe('rejected')
    await expect(createFactoryAgent(setup, 'Renamed', 'access', saved)).rejects.toThrow('Microsoft support can trace request ' + principal)
    expect(fetcher.mock.calls[0][1].body).toEqual(fetcher.mock.calls[1][1].body)
  })
  it('honors throttling before resubmitting a definitively rejected operation', async () => {
    const saved = journal()
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ error: { code: 'TooManyRequests' } }, { status: 429, headers: { 'Retry-After': '120' } }))
    vi.stubGlobal('fetch', fetcher)
    await expect(createFactoryAgent(setup, 'Helper', 'access', saved)).rejects.toThrow('429')
    expect(saved.record.stage).toBe('rejected')
    await expect(createFactoryAgent(setup, 'Helper', 'access', saved)).rejects.toThrow('throttling')
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('restricts polling to Microsoft Graph lifecycle operation URLs', () => {
    expect(factoryOperationPath('https://graph.microsoft.com' + path)).toBe(path)
    for (const url of ['https://example.org' + path, 'https://name@graph.microsoft.com' + path, '/v1.0/users', path + '?x=y']) {
      expect(() => factoryOperationPath(url)).toThrow()
    }
  })
  it('checks the tenant E7 entitlement and usable seats in the live Frontier SKU', async () => {
    const enabled = (skuId: string, count: number, used: number) => ({ skuId, capabilityStatus: 'Enabled', consumedUnits: used, prepaidUnits: { enabled: count } })
    const pool = { value: [enabled('9a18296a-025f-4e37-9ffa-30bf8d1ce775', 1, 1), enabled('304b93a3-b1f1-427f-aa02-da21e7c7d675', 25, 22)] }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(pool)).mockResolvedValueOnce(Response.json({ value: pool.value.slice(0, 1) })))
    await expect(availableFactorySeats('access')).resolves.toBe(3)
    await expect(availableFactorySeats('access')).rejects.toThrow('Frontier')
  })
  it('builds one factory package with the Microsoft preview template and both icons', () => {
    const files = unzipSync(teamsFactoryPackage(blueprintId, factoryPackageIcons))
    const manifest = JSON.parse(strFromU8(files['manifest.json']))
    expect(Object.keys(files).sort()).toEqual(['agentic-user.json', 'color.png', 'manifest.json', 'outline.png'])
    expect(manifest.manifestVersion).toBe('1.30')
    expect(manifest).not.toHaveProperty('bots')
    const entry = manifest.agenticUserTemplates[0]
    expect(JSON.parse(strFromU8(files[entry.file]))).toMatchObject({ id: entry.id, agentIdentityBlueprintId: blueprintId, communicationProtocol: 'activityProtocol' })
    expect([files['color.png'], files['outline.png']].map(bytes => Buffer.from(bytes).readUInt32BE(16))).toEqual([192, 32])
  })
})

describe('Agentic User instance routing and readiness', () => {
  const recipient = { agenticAppBlueprintId: blueprintId, agenticAppId: agentClientId, agenticUserId: agentUserId, tenantId }
  const value = { tenantId, agentIdentityBlueprintId: blueprintId, agenticUserId: agentUserId }
  const event = (valueType: string, fields: Record<string, unknown>) => factoryLifecycleSchema.parse({
    type: 'event', name: 'agentLifecycle', valueType, value: { ...value, ...fields },
  })
  it('binds messages and lifecycle to the user and rejects a mismatched conversation tenant', () => {
    expect(factoryAddress({ recipient, conversation: { tenantId } })).toEqual({ tenantId, blueprintId, agentClientId, agentUserId })
    expect(factoryAddress({ recipient, conversation: { tenantId: sponsor } })).toBeUndefined()
    expect(factoryAddress(event('AgenticUserDeleted', {}))).toMatchObject({ tenantId, blueprintId, agentUserId })
  })
  it('accepts the unversioned Teams onboarding and preserves the versioned manager received from Microsoft', () => {
    const received = [
      event('AgenticUserManagerUpdated', { eventType: 'agenticUserManagerUpdated', manager: { managerId: sponsor }, version: 2 }),
      event('AgenticUserEnabled', { eventType: 'agenticUserEnabled', version: 3 }),
      event('AgenticUserIdentityCreated', { eventType: 'agenticUserIdentityCreated', manager: { userId: principal } }),
      event('AgenticUserWorkloadOnboardingUpdated', { eventType: 'agenticUserWorkloadOnboardingUpdated',
        workloadName: 'Teams', workloadOnboardingState: 'succeeded' }),
    ]
    const final = received.reduce(updateFactoryState, factoryStateSchema.parse({}))
    expect(final.managerId).toBe(sponsor)
    expect(canMessageAsFactory(final)).toBe(true)
  })
  it('waits for Teams onboarding and rejects a stale enable on a disabled instance', () => {
    const blank = factoryStateSchema.parse({})
    const onboarding = event('AgenticUserWorkloadOnboardingUpdated', { workloadName: 'Teams', workloadOnboardingState: 'succeeded', version: 1 })
    expect(canMessageAsFactory(updateFactoryState(blank, { ...onboarding, value: { ...onboarding.value, workloadName: 'Exchange' } }))).toBe(false)
    const onboarded = updateFactoryState(blank, onboarding)
    expect(canMessageAsFactory(onboarded)).toBe(true)
    const disabled = updateFactoryState(onboarded, event('AgenticUserDisabled', { version: 7 }))
    expect(updateFactoryState(disabled, event('AgenticUserEnabled', { version: 6 }))).toBe(disabled)
    expect(canMessageAsFactory(disabled)).toBe(false)
    expect(canMessageAsFactory(updateFactoryState(disabled, event('AgenticUserEnabled', { version: 8 })))).toBe(true)
  })
})
