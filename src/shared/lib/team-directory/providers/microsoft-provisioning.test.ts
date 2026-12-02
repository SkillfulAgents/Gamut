import { createHash } from 'node:crypto'
import { unzipSync } from 'fflate'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { integrationConfigSchema } from '@shared/lib/agent-integrations/config-schema'
import { microsoftAppProvisioning } from './microsoft-provisioning'
import { microsoftCatalogAuthorization, rotateMicrosoftCatalogGrant } from './microsoft-catalog-grant'
import { ProvisioningCredentialsError, type ProvisionedAppRecord } from '../types'

const tenantId = '11111111-1111-4111-8111-111111111111'
const clientId = '22222222-2222-4222-8222-222222222222'
const subscriptionId = '33333333-3333-4333-8333-333333333333'
const appId = '44444444-4444-4444-8444-444444444444'
const objectId = '55555555-5555-4555-8555-555555555555'
const catalogId = '66666666-6666-4666-8666-666666666666'
const credentials = {
  tenantId, clientId, subscriptionId, clientSecret: 'directory-secret', resourceGroup: 'gamut-tests',
  accessToken: 'delegated-catalog', refreshToken: 'catalog-refresh', expiresAt: Date.now() + 3600_000, publicationMode: 'direct' as const,
}
const redirectUrl = 'https://workspace.example/callback'
const webhookUrl = 'https://relay.example/hook'
const icon = PNG.sync.write(new PNG({ width: 192, height: 192 }))
const outlineIcon = PNG.sync.write(new PNG({ width: 32, height: 32 }))
const json = (data: unknown, status = 200) => Response.json(data, { status })
const empty = () => new Response(null, { status: 204 })

afterEach(() => vi.unstubAllGlobals())

describe('Microsoft catalog authorization', () => {
  it('binds a PKCE web grant to the directory tenant and requests only review rights for submit-only publication', async () => {
    const handoff = await microsoftCatalogAuthorization.authorize(
      { subscriptionId, resourceGroup: 'test', publicationMode: 'review' },
      { id: 'test', tenantId, credentials }, redirectUrl,
    )
    const auth = new URL(handoff.url)
    expect(auth.pathname).toBe('/' + tenantId + '/oauth2/v2.0/authorize')
    expect(auth.searchParams.get('scope')).toBe('offline_access https://graph.microsoft.com/AppCatalog.Submit')
    expect(auth.searchParams.get('redirect_uri')).toBe(redirectUrl)
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toContain(tenantId + '/oauth2/v2.0/token')
      const params = init.body as URLSearchParams
      expect(params.get('code')).toBe('code')
      expect(params.get('client_secret')).toBe(credentials.clientSecret)
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(auth.searchParams.get('code_challenge'))
      return json({ access_token: 'delegated', refresh_token: 'renew-me', scope: 'AppCatalog.Submit', expires_in: 3600 })
    }))
    const result = await microsoftCatalogAuthorization.complete(handoff.context, 'code', redirectUrl)
    expect(result).toMatchObject({ publicationMode: 'review', tenantId, accessToken: 'delegated', refreshToken: 'renew-me' })
    expect(result).not.toHaveProperty('verifier')
    await expect(microsoftCatalogAuthorization.authorize({}, { id: 'other', tenantId: subscriptionId, credentials }, redirectUrl)).rejects.toThrow(/different tenants/)
  })

  it('preserves the last refresh token when Microsoft returns only an access token, and identifies revoked grants', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ access_token: 'renewed', expires_in: 3600, scope: 'AppCatalog.ReadWrite.All' }))
      .mockResolvedValueOnce(json({ error: 'invalid_grant' }, 400))
    vi.stubGlobal('fetch', fetch)
    expect(await rotateMicrosoftCatalogGrant(credentials)).toMatchObject({ accessToken: 'renewed', refreshToken: credentials.refreshToken })
    await expect(rotateMicrosoftCatalogGrant(credentials)).rejects.toBeInstanceOf(ProvisioningCredentialsError)
  })
})

describe('Traditional Microsoft app provisioning', () => {
  it.each(['direct', 'review'] as const)('resumes %s publication after losing the upload response, with one bot identity and one password', async publicationMode => {
    const publication = publicationMode === 'review' ? 'submitted' : 'published'
    const calls: string[] = []
    let authKeyIssued = false
    let ownerVisible = publicationMode === 'review'
    let uploaded = false
    let checkpoint: ProvisionedAppRecord = {}
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input)
      const method = init.method ?? 'GET'
      const route = method + ' ' + url.pathname
      calls.push(route)
      const token = new Headers(init.headers).get('Authorization')
      if (url.hostname === 'login.microsoftonline.com') {
        const scope = (init.body as URLSearchParams).get('scope')
        return json({ access_token: scope!.includes('azure.com') ? 'arm-app' : 'graph-app' })
      }
      if (url.hostname === 'management.azure.com') {
        expect(token).toBe('Bearer arm-app')
        const payload = JSON.parse(String(init.body))
        if (route.includes('/channels/')) {
          expect(payload.properties).toMatchObject({ channelName: 'MsTeamsChannel', properties: { isEnabled: true } })
        } else {
          expect(payload).toMatchObject({ sku: { name: 'F0' }, properties: { msaAppType: 'SingleTenant', msaAppId: appId, msaAppTenantId: tenantId, endpoint: webhookUrl } })
        }
        return json({})
      }
      if (url.pathname.includes('appCatalogs')) {
        expect(token).toBe('Bearer delegated-catalog')
        if (method === 'GET') {
          if (url.pathname.endsWith('/appDefinitions/definition')) return json({ error: { code: 'NotFound' } }, 404)
          expect(url.searchParams.get('$filter')).toBe("externalId eq '" + appId + "'")
          return json({ value: uploaded ? [{ id: catalogId, appDefinitions: [{ id: 'definition', version: '1.0.0', publishingState: publication }] }] : [] })
        }
        expect(url.searchParams.get('requiresReview')).toBe(publicationMode === 'review' ? 'true' : null)
        const zip = unzipSync(new Uint8Array(await (init.body as Blob).arrayBuffer()))
        const manifest = JSON.parse(new TextDecoder().decode(zip['manifest.json']))
        expect(manifest).toMatchObject({ id: appId, name: { short: 'Test Agent' }, bots: [{ botId: appId, scopes: ['personal', 'team', 'groupChat'], supportsFiles: true }] })
        expect(zip['color.png']).toEqual(new Uint8Array(icon))
        expect(zip['outline.png']).toEqual(new Uint8Array(outlineIcon))
        uploaded = true
        throw new TypeError('response was lost')
      }
      expect(token).toBe('Bearer graph-app')
      if (route.includes('/applications(uniqueName=')) return json({ id: objectId, appId })
      if (route.includes('/servicePrincipals(')) {
        if (!ownerVisible) {
          ownerVisible = true
          return json({ error: { code: 'Authorization_RequestDenied' } }, 403)
        }
        return empty()
      }
      if (route.endsWith('/addPassword')) {
        expect(authKeyIssued).toBe(false)
        authKeyIssued = true
        return json({ secretText: 'one-bot-secret' })
      }
      if (url.searchParams.get('$select') === 'passwordCredentials') return json({ passwordCredentials: [] })
      throw new Error('Unexpected request: ' + route)
    }))
    const provider = microsoftAppProvisioning.open({ ...credentials, publicationMode })
    const create = () => provider.createApp({
      name: 'Test Agent', icon, outlineIcon, redirectUrl, webhookUrl,
      operation: { id: 'stable-operation', record: checkpoint, async save(record: ProvisionedAppRecord) { checkpoint = record } },
    })
    await expect(create()).rejects.toThrow('response was lost')
    expect(checkpoint).toMatchObject({ appId, objectId, publicationMode, clientSecret: 'one-bot-secret' })
    const created = await create()
    expect(created).toMatchObject({
      config: { appId, tenantId, clientSecret: 'one-bot-secret', deliveryMode: 'https' },
      app: { appId, objectId, catalogId }, installMode: 'external', publicationStatus: publication,
      verification: { algorithm: 'microsoft-teams', app_id: appId, tenant_id: tenantId },
      installUrl: 'https://teams.microsoft.com/l/app/' + catalogId + '?tenantId=' + tenantId,
    })
    expect(created.app).not.toHaveProperty('clientSecret')
    expect(created.app.submittedDefinitionId).toBe(publicationMode === 'review' ? 'definition' : undefined)
    expect(integrationConfigSchema.safeParse({ provisionedApp: { app: created.app } }).success).toBe(true)
    const callsAfterUpload = calls.length
    await expect(create()).resolves.toEqual(created)
    expect(calls).toHaveLength(callsAfterUpload)
    expect(calls.filter(call => call.endsWith('/addPassword'))).toHaveLength(1)
    expect(calls.filter(call => call === 'POST /v1.0/appCatalogs/teamsApps')).toHaveLength(1)
    expect(new Set(calls.filter(call => call.includes('/botServices/') && !call.includes('/channels'))).size).toBe(1)
    expect(await provider.getPublicationStatus!(created.app)).toBe(publication)
    uploaded = false
    await expect(provider.getPublicationStatus!(created.app, 'submitted')).resolves.toBe('submitted')
    await expect(provider.getPublicationStatus!(created.app, 'published')).rejects.toThrow('has not returned this app')
  })

  it('will only resume in the original tenant', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const provider = microsoftAppProvisioning.open(credentials)
    await expect(provider.createApp({
      name: 'Test Agent', icon, outlineIcon, redirectUrl, webhookUrl,
      operation: { id: 'one-app', record: { tenantId: subscriptionId }, save: vi.fn() },
    })).rejects.toThrow('original Microsoft tenant')
    expect(fetch).not.toHaveBeenCalled()
  })

  const catalogPath = '/v1.0/appCatalogs/teamsApps/' + catalogId
  const savedApp = { appId, objectId, catalogId, tenantId, subscriptionId, resourceGroup: credentials.resourceGroup, resourceName: 'gamut-' + 'a'.repeat(32), version: '1.0.0' }

  const stagingId = '77777777-7777-4777-8777-777777777777'
  it.each([appId, catalogId, stagingId])('retains the exact review receipt and recovers a listed revision without uploading twice (%s)', async parentId => {
    const app = { ...savedApp, kind: 'traditional', colorIcon: icon.toString('base64'), outlineIcon: outlineIcon.toString('base64'), name: 'Test Agent' }
    const update = { id: 'opaque-definition', version: '1.0.1', teamsAppId: parentId, displayName: app.name, publishingState: 'submitted', '@odata.etag': 'provider-etag' }
    let uploads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input)
      if (!init.method) return json({ value: [{ id: catalogId, appDefinitions: uploads ? [update] : [] }] })
      expect(url.pathname).toBe(catalogPath + '/appDefinitions')
      expect(url.searchParams.get('requiresReview')).toBe('true')
      const files = unzipSync(new Uint8Array(await (init.body as Blob).arrayBuffer()))
      expect(JSON.parse(new TextDecoder().decode(files['manifest.json']))).toMatchObject({ id: appId, version: '1.0.1' })
      uploads++
      return json(update, 201)
    }))
    const provider = microsoftAppProvisioning.open({ ...credentials, publicationMode: 'review' })
    const first = await provider.updateApp(app, { icon })
    expect(first).toMatchObject({ publicationStatus: 'submitted', app: { appId, catalogId, version: '1.0.1', submittedDefinitionId: update.id, submittedDefinitionETag: 'provider-etag' } })
    expect(first.app?.submittedCatalogId).toBe(parentId === stagingId ? stagingId : undefined)
    expect(await provider.updateApp(app, { icon })).toEqual(first)
    expect(uploads).toBe(1)
  })

  it('records acknowledgement of a submitted package without adopting an older revision’s ID or ETag', async () => {
    const app = { ...savedApp, kind: 'traditional', colorIcon: icon.toString('base64'), outlineIcon: outlineIcon.toString('base64'), name: 'Test Agent', submittedDefinitionId: 'old', submittedDefinitionETag: 'old-etag' }
    const old = { id: 'old', version: '1.0.0', teamsAppId: catalogId, publishingState: 'published', '@odata.etag': 'old-etag' }
    vi.stubGlobal('fetch', vi.fn(async (_input: string, init: RequestInit) =>
      init.method === 'POST' ? json(old, 201) : json({ value: [{ id: catalogId, appDefinitions: [old] }] })))
    const provider = microsoftAppProvisioning.open({ ...credentials, publicationMode: 'review' })
    const result = await provider.updateApp(app, { icon })
    expect(result).toMatchObject({ publicationStatus: 'submitted', app: { version: '1.0.1' } })
    expect(result.app).not.toHaveProperty('submittedDefinitionId')
    expect(result.app).not.toHaveProperty('submittedDefinitionETag')
  })

  it('keeps the prior published app in the cleanup target when an updated definition is pending', async () => {
    const calls = recordCleanup(route => {
      if (route === 'GET ' + catalogPath) return json({ id: catalogId, appDefinitions: [{ id: 'original', version: '1.0.0', publishingState: 'published' }, { id: 'next', version: '1.0.1', publishingState: 'submitted' }] })
      expect(route).toBe('DELETE ' + catalogPath)
      return empty()
    })
    await microsoftAppProvisioning.open(credentials).deleteApp({ ...savedApp, version: '1.0.1', submittedDefinitionId: 'next' }, 'submitted')
    expect(calls).toContain('DELETE ' + catalogPath)
  })

  it('checks the saved review definition independently of the installed app and removes both entries on disconnect', async () => {
    const app = { ...savedApp, kind: 'traditional', colorIcon: icon.toString('base64'), outlineIcon: outlineIcon.toString('base64'), name: 'Test Agent', version: '1.0.1', submittedCatalogId: stagingId, submittedDefinitionId: 'staged' }
    const stagingPath = '/v1.0/appCatalogs/teamsApps/' + stagingId + '/appDefinitions/staged'
    const calls = recordCleanup(route => {
      if (route === 'GET /v1.0/appCatalogs/teamsApps') return json({ value: [{ id: catalogId, appDefinitions: [{ id: 'original', version: '1.0.0', publishingState: 'published' }] }] })
      if (route === 'GET ' + stagingPath) return json({ id: 'staged', version: '1.0.1', teamsAppId: stagingId, publishingState: 'submitted' })
      expect(['DELETE ' + stagingPath, 'DELETE ' + catalogPath]).toContain(route)
      return empty()
    })
    const provider = microsoftAppProvisioning.open(credentials)
    await expect(provider.getPublicationStatus!(app, 'submitted')).resolves.toBe('submitted')
    await provider.deleteApp(app, 'submitted')
    expect(calls).toEqual(expect.arrayContaining(['GET ' + stagingPath, 'DELETE ' + stagingPath, 'DELETE ' + catalogPath]))
  })

  function recordCleanup(catalogResponse: (route: string) => Response) {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input)
      if (url.hostname === 'login.microsoftonline.com') return json({ access_token: 'resource-access' })
      const route = (init.method ?? 'GET') + ' ' + url.pathname
      calls.push(route)
      if (url.pathname.includes('/appCatalogs/')) return catalogResponse(route)
      expect(init.method).toBe('DELETE')
      return empty()
    }))
    return calls
  }

  it.each([
    ['published', undefined, catalogPath],
    ['submitted', 'initial/definition', catalogPath + '/appDefinitions/initial%2Fdefinition'],
  ] as const)('deletes a %s app by the saved receipt without waiting for catalog search', async (status, submittedDefinitionId, path) => {
    const calls = recordCleanup(route => {
      expect(route).toBe('DELETE ' + path)
      return empty()
    })
    await microsoftAppProvisioning.open(credentials).deleteApp({ ...savedApp, submittedDefinitionId }, status)
    expect(calls).toContain('DELETE ' + path)
  })

  it('removes a now-published app when the pending definition in its receipt no longer exists', async () => {
    const calls = recordCleanup(route => {
      if (route === 'DELETE ' + catalogPath + '/appDefinitions/initial') return json({ error: { code: 'NotFound' } }, 404)
      if (route === 'GET ' + catalogPath) return json({ id: catalogId, appDefinitions: [{ id: 'approved', version: '1.0.0', publishingState: 'published' }] })
      expect(route).toBe('DELETE ' + catalogPath)
      return empty()
    })
    await microsoftAppProvisioning.open(credentials).deleteApp({ ...savedApp, submittedDefinitionId: 'initial' }, 'submitted')
    expect(calls).toContain('DELETE ' + catalogPath)
  })

  it('reports the catalog receipt when Microsoft hides a pending revision, and still retires the bot and credentials', async () => {
    const calls = recordCleanup(route => {
      expect(route).toBe('GET ' + catalogPath)
      return json({ error: { code: 'NotFound' } }, 404)
    })
    await expect(microsoftAppProvisioning.open(credentials).deleteApp(savedApp, 'submitted')).rejects.toThrow(catalogId)
    expect(calls).toContain('DELETE /v1.0/applications/' + objectId)
    expect(calls.some(route => route.startsWith('DELETE ') && route.endsWith('/botServices/' + savedApp.resourceName))).toBe(true)
  })
})
