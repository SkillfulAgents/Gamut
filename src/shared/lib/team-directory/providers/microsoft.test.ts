import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamsApi, TeamsRequestError } from '@shared/lib/chat-integrations/teams-api'
import { microsoftDirectoryProvider } from './microsoft'
import { microsoftRequest } from './microsoft-api'

const tenantId = '77588e7d-1888-47da-a5ce-f289bdd6675e'
const clientId = '8c3c6ad4-d963-4378-9764-983020977866'
const remoteId = '69f1b338-8101-4527-9592-023708343805'
const notifierCatalogId = '9f5df059-f35c-4547-9ed4-2e2a944eb102'
const credentials = { tenantId, clientId, clientSecret: 'test-secret' }
const open = (notify = false) => microsoftDirectoryProvider.open({
  id: 'directory', tenantId, credentials: { ...credentials, ...(notify ? { notifierCatalogId } : {}) },
})
const member = { id: remoteId, displayName: 'Ada', userPrincipalName: 'Ada@example.com', accountEnabled: true, userType: 'Member' }
const expected = { remoteId, tenantId, provider: 'microsoft', name: 'Ada', email: member.userPrincipalName, emailVerified: true }
const message = { headline: 'A & B', quote: '<tag>', link: { label: 'Join', url: 'https://gamut.test/join' } }
const graphToken = () => Response.json({ access_token: 'graph-token' })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Microsoft 365 directory', () => {
  it('pages one tenant, filtering disabled users, guests and agent identities and using their assigned work sign-in', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(graphToken())
      .mockResolvedValueOnce(Response.json({ value: [member, { ...member, userType: 'Guest' }, { ...member, accountEnabled: false },
        { ...member, '@odata.type': '#microsoft.graph.agentUser' }, { ...member, userPrincipalName: 'abc#EXT#@example.com' },
        { ...member, userPrincipalName: null, mail: 'contact@other.test' }],
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/users?$skiptoken=opaque' }))
      .mockResolvedValueOnce(Response.json({ value: [] }))
    vi.stubGlobal('fetch', fetch)
    expect(await open().listUsers()).toEqual([expected])
    const params = fetch.mock.calls[0][1]?.body as URLSearchParams
    expect(params.get('scope')).toBe('https://graph.microsoft.com/.default')
    expect(fetch.mock.calls[2][0]).toBe('https://graph.microsoft.com/v1.0/users?$skiptoken=opaque')
    expect(open().notifyUser).toBeUndefined()
  })

  it('keeps the token on Graph and reports the missing permission independently of provisioning', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(graphToken()).mockResolvedValueOnce(Response.json({
      value: [], '@odata.nextLink': 'https://example.test/v1.0/users?next=1',
    })).mockResolvedValueOnce(graphToken()).mockResolvedValueOnce(Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    await expect(open().listUsers()).rejects.toThrow('invalid directory page')
    await expect(microsoftDirectoryProvider.verify(credentials)).rejects.toThrow('User.Read.All')
    await expect(microsoftRequest('graph', 'token', '//example.test/steal')).rejects.toThrow('resource path')
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('keeps people search connected independently of the configured Teams notifier', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(graphToken())
      .mockResolvedValueOnce(Response.json({ value: [member] }))
    vi.stubGlobal('fetch', fetch)
    expect(await microsoftDirectoryProvider.verify({ ...credentials, notifierCatalogId })).toMatchObject({ tenantId })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('installs only the tenant notifier in the recipient’s personal scope after a definitive Teams refusal', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(graphToken()).mockResolvedValueOnce(new Response(null, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    const chat = vi.spyOn(TeamsApi.prototype, 'openPersonalChat').mockRejectedValueOnce(new TeamsRequestError(403))
      .mockResolvedValueOnce({ serviceUrl: 'https://smba.trafficmanager.net/amer', conversationId: '19:personal' })
    const send = vi.spyOn(TeamsApi.prototype, 'sendActivity').mockResolvedValue('m1')
    await open(true).notifyUser!(expected, message)
    expect(fetch.mock.calls[1][0]).toBe(`https://graph.microsoft.com/v1.0/users/${remoteId}/teamwork/installedApps`)
    expect(JSON.parse(fetch.mock.calls[1][1]?.body as string)).toEqual({
      'teamsApp@odata.bind': `https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/${notifierCatalogId}`,
    })
    expect(chat.mock.calls).toEqual([[remoteId], [remoteId]])
    expect(send).toHaveBeenCalledWith('https://smba.trafficmanager.net/amer', '19:personal',
      expect.objectContaining({ text: 'A &amp; B<br><blockquote>&lt;tag&gt;</blockquote><br><a href="https://gamut.test/join">Join</a>' }))
  })

  it('leaves foreign identities and uncertain deliveries alone, and tells an admin how to recover a blocked DM', async () => {
    const chat = vi.spyOn(TeamsApi.prototype, 'openPersonalChat').mockRejectedValueOnce(new TeamsRequestError(503))
      .mockResolvedValueOnce({ serviceUrl: 'https://smba.trafficmanager.net/amer', conversationId: '19:personal' })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(TeamsApi.prototype, 'sendActivity').mockRejectedValueOnce(new TeamsRequestError(403))
    const directory = open(true)
    await expect(directory.notifyUser!({ ...expected, tenantId: clientId }, message)).rejects.toThrow('another directory')
    expect(chat).not.toHaveBeenCalled()
    await expect(directory.notifyUser!(expected, message)).rejects.toThrow('503')
    await expect(directory.notifyUser!(expected, message)).rejects.toThrow('invitation is pending')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('preserves the invitation when Teams rejects a recipient removed since directory search', async () => {
    vi.spyOn(TeamsApi.prototype, 'openPersonalChat').mockRejectedValue(new TeamsRequestError(400))
    const send = vi.spyOn(TeamsApi.prototype, 'sendActivity')
    await expect(open(true).notifyUser!(expected, message)).rejects.toThrow('copy their invitation link from Settings')
    expect(send).not.toHaveBeenCalled()
  })

  it('verifies Microsoft signature, issuer, tenant, audience and nonce before identifying the invitee, and sends PKCE', async () => {
    const sign = await generateKeyPair('RS256')
    const jwk = { ...await exportJWK(sign.publicKey), kid: 'test-key', alg: 'RS256' }
    const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`
    const claims = { tid: tenantId, oid: remoteId, nonce: 'state' }
    const jwt = (extra: Record<string, string>) => new SignJWT({ ...claims, ...extra }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
      .setSubject('opaque').setAudience(clientId).setIssuer(issuer).setIssuedAt().setExpirationTime('5m').sign(sign.privateKey)
    let idToken = await jwt({})
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) =>
      String(url).includes('/keys') ? Response.json({ keys: [jwk] }) : Response.json({ id_token: idToken }))
    vi.stubGlobal('fetch', fetch)
    const verify = open().inviteIdentity!
    const input = { redirectUrl: 'https://gamut.test/api/team-directories/invites/callback', state: 'state', verifier: 'verifier', code: 'code' }
    const url = new URL(verify.authorizationUrl({ ...input, email: 'ada@example.com', challenge: 'challenge' }))
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('nonce')).toBe('state')
    expect(await verify.verify(input)).toEqual({ tenantId, remoteId })
    expect((fetch.mock.calls[0][1]?.body as URLSearchParams).get('code_verifier')).toBe('verifier')
    idToken = await jwt({ nonce: 'wrong' })
    await expect(verify.verify(input)).rejects.toThrow()
    idToken = await jwt({ tid: clientId })
    await expect(verify.verify(input)).rejects.toThrow()
  })
})
