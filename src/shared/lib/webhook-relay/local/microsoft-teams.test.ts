// Adapted from the platform proxy (SkillfulAgents/platform, apps/proxy/src/webhooks/microsoft-teams.test.ts):
// the same Bot Connector deliveries get the same answers from the local relay's ingest.
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalWebhookEndpoint } from './endpoint-schema'
import { handleIngest, type IngestDelivery } from './ingest'
import { botFrameworkSigningKeys, type TeamsSigningKeys } from './microsoft-teams'

const now = 1_800_000_000
const metadataUrl = 'https://login.botframework.com/v1/.well-known/openidconfiguration'
const keysUrl = 'https://login.botframework.com/v1/.well-known/keys'
const issuer = 'https://api.botframework.com'
const serviceUrl = 'https://smba.trafficmanager.net/amer/'
const appId = 'aa001122-3344-5566-7788-99aabbccdd00'
const tenantId = 'bb001122-3344-5566-7788-99aabbccdd00'
const endpointId = 'whep_12345678-1234-5678-abcd-aaaaaaaaaaaa'
const profile = { algorithm: 'microsoft-teams' as const, app_id: appId, tenant_id: tenantId }
const endpoint: LocalWebhookEndpoint = {
  id: endpointId, scope: 'member', name: 'Teams', status: 'active', verification: profile, filterExp: null,
  createdAt: '2026-01-01T00:00:00.000Z', disabledAt: null,
}
const activity = {
  type: 'message', channelId: 'msteams', recipient: { id: `28:${appId}` }, serviceUrl,
  conversation: { id: 'conv', tenantId }, channelData: { tenant: { id: tenantId } },
}
const jwtClaims = { iss: issuer, aud: appId, exp: now + 3600, nbf: now - 60, serviceurl: serviceUrl }
const card = { type: 'invoke', name: 'adaptiveCard/action' }
let key: CryptoKey
let otherKey: CryptoKey
let keys: unknown[]
let teamsKeys: TeamsSigningKeys

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  const other = await generateKeyPair('RS256')
  key = pair.privateKey
  otherKey = other.privateKey
  keys = [
    { ...await exportJWK(pair.publicKey), kid: 'teams', endorsements: ['msteams'] },
    { ...await exportJWK(other.publicKey), kid: 'other', endorsements: ['webchat'] },
  ]
})
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === metadataUrl) {
      return Response.json({ issuer, jwks_uri: keysUrl, id_token_signing_alg_values_supported: ['RS256'] })
    }
    if (String(input) === keysUrl) return Response.json({ keys })
    throw new Error('Unexpected URL')
  }))
  // A fresh relay: its own key cache, fetched through Microsoft's metadata.
  teamsKeys = botFrameworkSigningKeys()
})
afterEach(() => vi.unstubAllGlobals())

function sign(claims: JWTPayload = jwtClaims, kid = 'teams', signingKey = key) {
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid }).sign(signingKey)
}

async function ingest(options: {
  token?: string | null; fields?: Record<string, unknown>; method?: string; query?: string
  row?: Partial<LocalWebhookEndpoint> | Record<string, unknown>; keep?: (delivery: IngestDelivery) => boolean
} = {}) {
  const method = options.method ?? 'POST'
  const body = JSON.stringify({ ...activity, ...options.fields })
  const token = options.token === undefined ? await sign() : options.token
  const keep = vi.fn<(delivery: IngestDelivery) => boolean>(options.keep ?? (() => true))
  const request = new Request(`https://hooks.test/hooks/${endpointId}${options.query ?? ''}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body }),
  })
  const result = await handleIngest(request, endpointId, {
    lookupEndpoint: async () => ({ ...endpoint, ...options.row }) as LocalWebhookEndpoint,
    admit: async () => true,
    keep,
    publicUrl: (id, search) => `https://hooks.test/hooks/${id}${search}`,
    teamsKeys,
    nowSecs: () => now,
    log: () => {},
  })
  const delivered = keep.mock.calls.filter(([delivery]) => !delivery.filtered && delivery.envelope.kind === 'event')
  return { body, response: result.response, outcome: result.outcome, keep, delivered }
}

describe('Teams Bot Connector webhook delivery', () => {
  it.each([{}, { type: 'invoke', name: 'fileConsent/invoke' }, { type: 'messageReaction' }])(
    'keeps an authenticated activity once and acknowledges it with an empty body', async (fields) => {
      const { body, response, keep, delivered, outcome } = await ingest({ fields })
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('')
      expect(outcome).toBe('verified')
      expect(keep).toHaveBeenCalledTimes(1)
      expect(keep.mock.calls[0][0]).toMatchObject({
        filtered: false,
        envelope: { kind: 'event', verified: true, verification_algorithm: 'microsoft-teams', body_encoding: 'utf8', body },
      })
      // The bearer token is checked and kept nowhere.
      expect(keep.mock.calls[0][0].envelope.headers).not.toHaveProperty('authorization')
      expect(delivered).toHaveLength(1)
    },
  )
  it('returns a Teams card receipt on the invoke HTTP request after keeping it', async () => {
    const { response, keep } = await ingest({ fields: card })
    expect(keep).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: 'Gamut received your response for processing.',
    })
  })
  it('asks Microsoft to retry, without a receipt, when the relay has no room for it', async () => {
    const { response } = await ingest({ fields: card, keep: () => false })
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('60')
    expect(await response.json()).not.toHaveProperty('statusCode')
  })
  it('does not report processing for a filtered card', async () => {
    const { response, delivered, keep } = await ingest({ fields: card, row: { filterExp: 'false' } })
    expect(response.status).toBe(403)
    expect(keep.mock.calls[0][0].filtered).toBe(true)
    expect(delivered).toHaveLength(0)
  })
  it('declines unsupported invokes before keeping them', async () => {
    const { response, keep } = await ingest({ fields: { type: 'invoke', name: 'composeExtension/query' } })
    expect(response.status).toBe(501)
    expect(keep).not.toHaveBeenCalled()
  })
  it('requires Microsoft auth even for a generic registration handshake', async () => {
    const { response, keep } = await ingest({
      fields: { type: 'url_verification', challenge: 'echo' }, token: null, query: '?validationToken=echo',
    })
    expect(response.status).toBe(401)
    expect(keep).not.toHaveBeenCalled()
  })
  it('requires POST', async () => {
    const { response, keep } = await ingest({ method: 'GET' })
    expect(response.status).toBe(405)
    expect(keep).not.toHaveBeenCalled()
  })
  it.each([
    { iss: 'https://login.microsoftonline.com/' }, { aud: tenantId }, { aud: [tenantId, appId] },
    { exp: now - 3600 }, { exp: undefined }, { nbf: now + 600 },
    { serviceurl: 'https://smba.trafficmanager.net/emea/' }, { serviceurl: undefined },
  ])('rejects a signed token whose claims do not bind this installation: %o', async (claims) => {
    const { response, keep } = await ingest({ token: await sign({ ...jwtClaims, ...claims }) })
    expect(response.status).toBe(401)
    expect(keep).not.toHaveBeenCalled()
  })
  it.each([
    { recipient: { id: tenantId } }, { channelId: 'webchat' },
    { conversation: { tenantId: appId } }, { channelData: { tenant: { id: appId } } },
    { conversation: {}, channelData: {} }, { serviceUrl: 'https://other.test/amer/' },
  ])('rejects an activity with a different bot, channel, tenant or service: %o', async (fields) => {
    const { response, keep } = await ingest({ fields })
    expect(response.status).toBe(401)
    expect(keep).not.toHaveBeenCalled()
  })
  it('rejects a body that is not an activity', async () => {
    const { response, keep } = await ingest({ fields: { type: '' } })
    expect(response.status).toBe(400)
    expect(keep).not.toHaveBeenCalled()
  })
  it('requires a valid signature and a Teams endorsement on that specific key', async () => {
    const invalid = await ingest({ token: await sign(jwtClaims, 'teams', otherKey) })
    expect(invalid.response.status).toBe(401)
    expect(invalid.keep).not.toHaveBeenCalled()
    const unendorsed = await ingest({ token: await sign(jwtClaims, 'other', otherKey) })
    expect(unendorsed.response.status).toBe(403)
    expect(unendorsed.keep).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(2) // One discovery and one key-set fetch for both requests.
  })
  it('refuses a key set whose URL is off Microsoft\'s origin', async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === metadataUrl) {
        return Response.json({ issuer, jwks_uri: 'https://attacker.test/keys', id_token_signing_alg_values_supported: ['RS256'] })
      }
      return Response.json({ keys })
    })
    const { response, keep } = await ingest()
    expect(response.status).toBe(503)
    expect(keep).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalledWith(new URL('https://attacker.test/keys'), expect.anything())
  })
  it('asks for a retry while Microsoft key discovery is down', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('Discovery unavailable'))
    const { response, keep, outcome } = await ingest()
    expect(response.status).toBe(503)
    expect(outcome).toBe('verification_unavailable')
    expect(keep).not.toHaveBeenCalled()
  })
  it('fails closed on a stale or malformed stored Teams profile', async () => {
    const { response, keep } = await ingest({ row: { verification: { algorithm: 'microsoft-teams' } } })
    expect(response.status).toBe(503)
    expect(keep).not.toHaveBeenCalled()
  })
})
