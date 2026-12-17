/**
 * Fixture-driven conformance of the local relay's ingest against the platform
 * proxy's own fixtures (__fixtures__/hooks, copied from SkillfulAgents/platform
 * apps/proxy/src/webhooks/__fixtures__/hooks; regenerate them there). Each
 * fixture is a recorded delivery, the endpoint it went to, and what the
 * platform answers and stores: the local relay must answer the same and keep
 * the same envelope. Adapted from the platform's hooks-conformance.test.ts.
 *
 * The fixtures were signed for the platform's URL (/v1/hooks/{id}); the
 * harness hands that URL to ingest as the public one, which is what a profile
 * that signs the URL (Square, HubSpot) checks.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalWebhookEndpoint } from './endpoint-schema'
import { handleIngest, MAX_BODY_BYTES, type IngestDelivery } from './ingest'
import type { TeamsSigningKeys } from './microsoft-teams'

const FIXTURES_DIR = join(__dirname, '__fixtures__', 'hooks')
const EXTERNAL_URL = 'https://hooks.example.test'

interface FixtureRequest {
  method: string
  path: string
  headers: Record<string, string>
  bodyBase64: string
  nowSecs: number
}

interface FixtureExpect {
  status: number
  responseBody?: string
  responseHeaders?: Record<string, string>
  insert: {
    count: number
    envelope?: Record<string, unknown>
    status?: string
    absentKeys?: string[]
  }
}

/** The platform's registry row. */
interface PlatformEndpointRow {
  id: string
  member_id: string
  name: string
  status: string
  verification: unknown
  filter_exp?: string | null
}

interface Fixture {
  name: string
  request: FixtureRequest
  endpoint: PlatformEndpointRow | null
  expect: FixtureExpect
}

function loadFixtures(): Fixture[] {
  return readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(FIXTURES_DIR, entry.name)
      const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'))
      return { name: entry.name, request: read('request.json'), endpoint: read('endpoint.json'), expect: read('expect.json') }
    })
}

const fixtures = loadFixtures()

function toLocalEndpoint(row: PlatformEndpointRow): LocalWebhookEndpoint {
  // Some fixtures store what the engine must soft-fail on, so this is cast, not parsed.
  return {
    id: row.id,
    scope: row.member_id,
    name: row.name,
    status: row.status,
    verification: row.verification ?? null,
    filterExp: row.filter_exp ?? null,
    createdAt: '2026-01-01T00:00:00.000Z',
    disabledAt: null,
  } as LocalWebhookEndpoint
}

/**
 * A minimal Request exposing what ingest reads, built by hand so a fixture
 * can pin headers fetch would refuse (content-length).
 */
function buildRequest(fx: FixtureRequest, bodyOverride?: Uint8Array): { request: Request; rawId: string } {
  const bytes = bodyOverride ?? new Uint8Array(Buffer.from(fx.bodyBase64, 'base64'))
  const localPath = fx.path.replace(/^\/v1\/hooks\//, '/hooks/')
  const request = {
    method: fx.method,
    url: `${EXTERNAL_URL}${localPath}`,
    headers: new Headers(fx.headers),
    body: null,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Request
  return { request, rawId: localPath.slice('/hooks/'.length).split('?')[0] }
}

const noTeamsKeys: TeamsSigningKeys = {
  getKey: async () => { throw new Error('no Teams fixtures here') },
  endorsementsOf: () => [],
}

function harness(endpoint: PlatformEndpointRow | null, nowSecs: number, options: { admit?: boolean; keep?: boolean } = {}) {
  const kept: IngestDelivery[] = []
  const admitted: string[] = []
  const deps = {
    lookupEndpoint: async (id: string) => (endpoint && endpoint.id === id ? toLocalEndpoint(endpoint) : null),
    admit: async (id: string) => {
      admitted.push(id)
      return options.admit ?? true
    },
    keep: (delivery: IngestDelivery) => {
      kept.push(delivery)
      return options.keep ?? true
    },
    publicUrl: (id: string, search: string) => `${EXTERNAL_URL}/v1/hooks/${id}${search}`,
    teamsKeys: noTeamsKeys,
    nowSecs: () => nowSecs,
    log: () => {},
  }
  return { deps, kept, admitted }
}

async function run(fx: FixtureRequest, endpoint: PlatformEndpointRow | null, options: { admit?: boolean; keep?: boolean; body?: Uint8Array } = {}) {
  const h = harness(endpoint, fx.nowSecs, options)
  const { request, rawId } = buildRequest(fx, options.body)
  const result = await handleIngest(request, rawId, h.deps)
  return { ...h, ...result }
}

beforeEach(() => {
  // Deps are injected, so ingest must never touch the network: this also
  // proves an SNS SubscribeURL is never fetched.
  vi.stubGlobal('fetch', vi.fn(() => {
    throw new Error('conformance harness: unexpected outbound fetch')
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('local relay ingest conformance with the platform fixtures', () => {
  it('has fixtures to run', () => {
    expect(fixtures.length).toBeGreaterThan(30)
  })

  for (const fixture of fixtures) {
    it(fixture.name, async () => {
      const { response, kept } = await run(fixture.request, fixture.endpoint)

      expect(response.status).toBe(fixture.expect.status)
      if (fixture.expect.responseBody !== undefined) expect(await response.text()).toBe(fixture.expect.responseBody)
      for (const [header, value] of Object.entries(fixture.expect.responseHeaders ?? {})) {
        expect(response.headers.get(header)).toBe(value)
      }

      expect(kept).toHaveLength(fixture.expect.insert.count)
      if (fixture.expect.insert.count > 0 && fixture.expect.insert.envelope) {
        const stored = kept[0]
        expect(stored.endpoint.id).toBe(fixture.endpoint!.id)
        expect(stored.endpoint.scope).toBe(fixture.endpoint!.member_id)
        expect(stored.envelope).toMatchObject(fixture.expect.insert.envelope)
        // A 'filtered' row is the platform's way of keeping a delivery it never delivers.
        expect(stored.filtered).toBe(fixture.expect.insert.status === 'filtered')
        for (const key of fixture.expect.insert.absentKeys ?? []) expect(stored.envelope).not.toHaveProperty(key)
        // Where the sender posted, as this relay publishes it.
        expect(stored.envelope.url).toBe(`${EXTERNAL_URL}${fixture.request.path}`)
      }
    })
  }
})

describe('local relay ingest robustness', () => {
  const eventFixture = fixtures.find((f) => f.name === 'no-handshake-first-delivery')!

  it('rejects a body just over the cap with 413 and accepts one just under', async () => {
    const headers = Object.fromEntries(Object.entries(eventFixture.request.headers).filter(([name]) => name !== 'content-length'))
    const over = await run({ ...eventFixture.request, headers }, eventFixture.endpoint, { body: new Uint8Array(MAX_BODY_BYTES + 1).fill(0x61) })
    expect(over.response.status).toBe(413)
    expect(over.kept).toHaveLength(0)
    const under = await run({ ...eventFixture.request, headers }, eventFixture.endpoint, { body: new Uint8Array(MAX_BODY_BYTES).fill(0x61) })
    expect(under.response.status).toBe(200)
    expect(under.kept).toHaveLength(1)
  })

  it('cancels a stream body at the cap instead of buffering it whole', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61)
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(chunk)
      },
    })
    const h = harness(eventFixture.endpoint, eventFixture.request.nowSecs)
    const request = new Request(`${EXTERNAL_URL}/hooks/${eventFixture.endpoint!.id}`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
    const { response } = await handleIngest(request, eventFixture.endpoint!.id, h.deps)
    expect(response.status).toBe(413)
    expect(h.kept).toHaveLength(0)
    expect(pulls).toBeLessThanOrEqual(Math.ceil((MAX_BODY_BYTES + 1) / chunk.byteLength) + 3)
  })

  it('keeps NUL-containing input NUL-free, as the platform does', async () => {
    const { response, kept } = await run(
      { ...eventFixture.request, path: `${eventFixture.request.path}?x=%00ok` },
      eventFixture.endpoint,
      { body: new Uint8Array([0x00]) },
    )
    expect(response.status).toBe(200)
    expect(kept[0].envelope.body_encoding).toBe('base64')
    expect(kept[0].envelope.body).toBe(Buffer.from([0x00]).toString('base64'))
    expect(kept[0].envelope.query?.x).toBe('ok')
    expect(JSON.stringify(kept[0].envelope)).not.toContain('\\u0000')
  })

  it('keeps a replayed identical request twice (no dedup, as on the platform)', async () => {
    const first = await run(eventFixture.request, eventFixture.endpoint)
    const second = await run(eventFixture.request, eventFixture.endpoint)
    expect(first.kept).toHaveLength(1)
    expect(second.kept).toHaveLength(1)
  })

  it('answers 429 when the endpoint is over its rate limit, and keeps nothing', async () => {
    const { response, kept, outcome } = await run(eventFixture.request, eventFixture.endpoint, { admit: false })
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('60')
    expect(outcome).toBe('rate_limited')
    expect(kept).toHaveLength(0)
  })

  it('never counts an unknown or malformed id against a rate limit (the limit follows the lookup)', async () => {
    const unknown = await run({ ...eventFixture.request, path: '/v1/hooks/whep_00000000-0000-4000-8000-000000000000' }, eventFixture.endpoint)
    expect(unknown.response.status).toBe(404)
    expect(unknown.admitted).toHaveLength(0)
    const malformed = await run({ ...eventFixture.request, path: '/v1/hooks/..%2F..%2Fetc' }, eventFixture.endpoint)
    expect(malformed.response.status).toBe(404)
    expect(malformed.admitted).toHaveLength(0)
  })

  it('answers 404 for a disabled endpoint exactly as for an unknown one', async () => {
    const disabled = await run(eventFixture.request, { ...eventFixture.endpoint!, status: 'disabled' })
    const unknown = await run({ ...eventFixture.request, path: '/v1/hooks/whep_00000000-0000-4000-8000-000000000000' }, eventFixture.endpoint)
    expect(disabled.response.status).toBe(404)
    expect(await disabled.response.text()).toBe(await unknown.response.text())
  })

  it('answers 502 when the endpoint lookup fails', async () => {
    const h = harness(eventFixture.endpoint, eventFixture.request.nowSecs)
    const { request, rawId } = buildRequest(eventFixture.request)
    const { response, outcome } = await handleIngest(request, rawId, { ...h.deps, lookupEndpoint: async () => { throw new Error('db down') } })
    expect(response.status).toBe(502)
    expect(outcome).toBe('lookup_error')
  })

  it('asks the sender to retry when the relay has no room for an event', async () => {
    const { response, outcome } = await run(eventFixture.request, eventFixture.endpoint, { keep: false })
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('60')
    expect(outcome).toBe('backlogged')
  })

  it('still answers a registration handshake when the relay has no room for it', async () => {
    const slack = fixtures.find((f) => f.name === 'slack-url-verification')!
    const { response, outcome } = await run(slack.request, slack.endpoint, { keep: false })
    expect(response.status).toBe(200)
    expect(outcome).toBe('handshake')
  })

  type Mutation = { label: string; mutate: (fx: FixtureRequest) => FixtureRequest }
  const mutations: Mutation[] = [
    {
      label: 'body byte flipped',
      mutate: (fx) => {
        const bytes = Buffer.from(fx.bodyBase64, 'base64')
        if (bytes.length > 0) bytes[0] = bytes[0] ^ 0xff
        return { ...fx, bodyBase64: bytes.toString('base64') }
      },
    },
    { label: 'all headers dropped', mutate: (fx) => ({ ...fx, headers: {} }) },
    {
      label: 'garbage query appended',
      mutate: (fx) => ({ ...fx, path: `${fx.path}${fx.path.includes('?') ? '&' : '?'}%00fuzz=%ff%fe&challenge` }),
    },
    { label: 'method swapped to PUT', mutate: (fx) => ({ ...fx, method: 'PUT' }) },
    { label: 'body replaced with truncated JSON', mutate: (fx) => ({ ...fx, bodyBase64: Buffer.from('{"unterminated":').toString('base64') }) },
    {
      label: 'signature-ish headers set to garbage',
      mutate: (fx) => ({
        ...fx,
        headers: Object.fromEntries(Object.entries(fx.headers).map(([k, v]) => [k, /signature|timestamp/i.test(k) ? ',,v1,== garbage' : v])),
      }),
    },
  ]

  for (const mutation of mutations) {
    it(`survives: ${mutation.label}`, async () => {
      for (const fixture of fixtures) {
        const { response, kept } = await run(mutation.mutate(fixture.request), fixture.endpoint)
        expect(response.status, `${fixture.name} under "${mutation.label}" returned ${response.status}`).toBeLessThan(500)
        expect(response.status).toBeGreaterThanOrEqual(200)
        // A flipped body never verifies.
        if (mutation.label === 'body byte flipped' && fixture.request.bodyBase64.length > 0) {
          for (const stored of kept) {
            if (stored.envelope.kind === 'event' && fixture.endpoint?.verification) {
              expect(stored.envelope.verified, `${fixture.name}: flipped body must not verify`).toBe(false)
            }
          }
        }
      }
    })
  }
})
