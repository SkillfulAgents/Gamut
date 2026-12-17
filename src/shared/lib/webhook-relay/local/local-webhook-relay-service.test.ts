import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerTasks } from '@shared/lib/background-work/testing/register-tasks'

vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

import { WebhookEndpointError, WebhookRelayUnavailableError, isEndpointLimitError } from '../errors'
import type { RelayAcceptResult, RelayConsumer, RelayEvent, WebhookRelaySnapshot } from '../types'
import type { LocalWebhookEndpoint } from './endpoint-schema'
import type { LocalEndpointStore } from './endpoint-store'
import type { ListenForWebhooks, ListenOptions } from './listener'
import { listenForWebhooks } from './listener'
import { LocalWebhookRelayService, type LocalWebhookRelayDeps, type LocalWebhookRelayOptions } from './local-webhook-relay-service'
import type { TeamsSigningKeys } from './microsoft-teams'
import { probePublicUrl, type UrlProbes } from './probe'

const PUBLIC_URL = 'https://hooks.example.test/gamut'
const SLACK_SECRET = '8f742231b10e8888abcd99yyyzzz85a5'
const GITHUB_SECRET = 'github-secret'

// ============================================================================
// Fakes
// ============================================================================

function memoryStore(): LocalEndpointStore & { records: Map<string, LocalWebhookEndpoint> } {
  const records = new Map<string, LocalWebhookEndpoint>()
  return {
    records,
    get: async (id) => structuredClone(records.get(id) ?? null),
    create: async (endpoint) => {
      if (records.has(endpoint.id)) return false
      records.set(endpoint.id, structuredClone(endpoint))
      return true
    },
    update: async (id, change) => {
      const current = records.get(id)
      if (!current) return null
      const next = change(structuredClone(current))
      records.set(id, next)
      return structuredClone(next)
    },
    countActive: async () => [...records.values()].filter((endpoint) => endpoint.status === 'active').length,
  }
}

/** Captures the listener's request handler instead of opening a port; `fail` makes the next opens throw. */
function fakeListen() {
  const state = { handle: null as ListenOptions['handle'] | null, opens: 0, closes: 0, fail: 0 }
  const listen: ListenForWebhooks = async (options) => {
    state.opens++
    if (state.fail > 0) {
      state.fail--
      throw new Error('listen EADDRINUSE: address already in use 0.0.0.0:47892')
    }
    state.handle = options.handle
    return { host: options.host, port: options.port, close: async () => { state.closes++ } }
  }
  return { state, listen }
}

const noTeamsKeys: TeamsSigningKeys = { getKey: async () => { throw new Error('no keys') }, endorsementsOf: () => [] }

/** One-time codes in memory, as AppState keeps them for the deployment. */
function memoryProbes(): UrlProbes & { issued: Set<string> } {
  const issued = new Set<string>()
  let next = 0
  return {
    issued,
    issue: async () => {
      const nonce = `nonce-${++next}`
      issued.add(nonce)
      return nonce
    },
    recognize: async (nonce) => issued.delete(nonce),
  }
}

let store: ReturnType<typeof memoryStore>
let listener: ReturnType<typeof fakeListen>
let admitted: boolean
let probes: ReturnType<typeof memoryProbes>
let relay: LocalWebhookRelayService

function createRelay(options: LocalWebhookRelayOptions = {}, overrides: Partial<LocalWebhookRelayDeps> = {}) {
  relay = new LocalWebhookRelayService(
    { publicUrl: PUBLIC_URL, port: 47892, host: '0.0.0.0' },
    {
      store,
      inbound: { mode: 'port', listen: listener.listen },
      teamsKeys: noTeamsKeys,
      probes,
      admit: async () => admitted,
      detach: (fn) => fn(),
      ...overrides,
    },
    options,
  )
  registerTasks(relay)
  return relay
}

async function startRelay(options: LocalWebhookRelayOptions = {}, overrides: Partial<LocalWebhookRelayDeps> = {}) {
  await createRelay(options, overrides).start()
  return relay
}

function consumer(
  endpointIds: string[],
  accept: RelayConsumer['accept'] = async () => 'accepted',
  scope = 'local',
  id = `consumer:${scope}:${endpointIds.join(',')}`,
): RelayConsumer & { accept: ReturnType<typeof vi.fn> } {
  return { id, scope, endpointIds, accept: vi.fn(accept) }
}

async function settle() {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0)
}

/** Every event a consumer was offered, in order. */
function offered(c: { accept: ReturnType<typeof vi.fn> }): RelayEvent[] {
  return c.accept.mock.calls.flatMap(([events]) => events as RelayEvent[])
}

function post(endpointId: string, body: unknown, headers: Record<string, string> = {}, path = `/gamut/hooks/${endpointId}`): Promise<Response> {
  return relay.handleRequest(new Request(`http://127.0.0.1:47892${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

function slackHeaders(body: string, timestamp = Math.floor(Date.now() / 1000)): Record<string, string> {
  const signature = createHmac('sha256', SLACK_SECRET).update(`v0:${timestamp}:${body}`).digest('hex')
  return { 'x-slack-request-timestamp': String(timestamp), 'x-slack-signature': `v0=${signature}` }
}

const slackProfile = {
  algorithm: 'hmac-sha256' as const, encoding: 'hex' as const, header: 'x-slack-signature', prefix: 'v0=',
  template: 'v0:{timestamp}:{body}', timestamp_header: 'x-slack-request-timestamp', secret: SLACK_SECRET,
}
const githubProfile = {
  algorithm: 'hmac-sha256' as const, encoding: 'hex' as const, header: 'x-hub-signature-256', prefix: 'sha256=',
  template: '{body}', secret: GITHUB_SECRET,
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-04T12:00:00.000Z'))
  store = memoryStore()
  listener = fakeListen()
  admitted = true
  probes = memoryProbes()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  await relay?.stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ============================================================================
// Tests
// ============================================================================

describe('LocalWebhookRelayService', () => {
  describe('status and lifecycle', () => {
    it('is stopped until started, then receives directly once its listener is open', async () => {
      createRelay()
      expect(relay.kind).toBe('local')
      expect(relay.receivesComposioTriggers).toBe(false)
      expect(relay.snapshot()).toMatchObject({ available: false, unavailableReason: 'stopped', transport: 'idle' })
      await relay.start()
      expect(relay.snapshot()).toEqual({ available: true, unavailableReason: null, transport: 'direct', lastClaimAt: null, lastError: null })
      expect(listener.state.opens).toBe(1)
    })

    it('reports its listener down when the port cannot be opened, and keeps trying until it opens', async () => {
      listener.state.fail = 2
      const changes: WebhookRelaySnapshot[] = []
      createRelay({ listenRetryDelaysMs: [5_000, 30_000] })
      relay.onChange((snapshot) => changes.push(snapshot))
      await relay.start()
      expect(relay.snapshot()).toMatchObject({ available: false, unavailableReason: 'listener_unavailable', transport: 'idle' })
      expect(relay.snapshot().lastError).toContain('EADDRINUSE')

      await vi.advanceTimersByTimeAsync(5_000)
      expect(listener.state.opens).toBe(2)
      expect(relay.snapshot().available).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(listener.state.opens).toBe(3)
      expect(relay.snapshot()).toMatchObject({ available: true, transport: 'direct', lastError: null })
      expect(changes.map((snapshot) => snapshot.unavailableReason)).toEqual(['listener_unavailable', null])
    })

    it('never fails its start (the relay is critical to boot) when it cannot listen', async () => {
      listener.state.fail = 1
      await expect(startRelay()).resolves.toBeDefined()
    })

    it('closes its listener and stops trying to open one on stop', async () => {
      listener.state.fail = 1
      await startRelay({ listenRetryDelaysMs: [5_000] })
      await relay.stop()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(listener.state.opens).toBe(1)
      expect(relay.snapshot().unavailableReason).toBe('stopped')

      await relay.start()
      expect(relay.snapshot().available).toBe(true)
      await relay.stop()
      expect(listener.state.closes).toBe(1)
    })

    it('answers its health check and 404s anything that is not a hook', async () => {
      await startRelay()
      const health = await relay.handleRequest(new Request('http://127.0.0.1/healthz'))
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true, service: 'gamut-webhook-relay' })
      expect((await relay.handleRequest(new Request('http://127.0.0.1/api/agents'))).status).toBe(404)
      expect((await relay.handleRequest(new Request('http://127.0.0.1/gamut/hooks/'))).status).toBe(404)
    })
  })

  describe('endpoints', () => {
    it('mints an endpoint at its public URL, under the scope that asked, never handing back the secret', async () => {
      await startRelay()
      const endpoint = await relay.createEndpoint('sub_a', { name: '  GitHub pushes ', verification: githubProfile, filterExp: 'body.ref == "refs/heads/main"' })
      expect(endpoint.id).toMatch(/^whep_[0-9a-f-]{36}$/)
      expect(endpoint.url).toBe(`${PUBLIC_URL}/hooks/${endpoint.id}`)
      expect(endpoint).toMatchObject({ name: 'GitHub pushes', status: 'active', filter_exp: 'body.ref == "refs/heads/main"' })
      expect(endpoint.verification).toEqual({
        algorithm: 'hmac-sha256', encoding: 'hex', header: 'x-hub-signature-256', prefix: 'sha256=', template: '{body}', has_secret: true,
      })
      expect(JSON.stringify(endpoint)).not.toContain(GITHUB_SECRET)
      expect(store.records.get(endpoint.id)).toMatchObject({ scope: 'sub_a', verification: githubProfile })
    })

    it('refuses what the platform refuses, in its words', async () => {
      await startRelay()
      const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)
      const badTemplate = await refusal(relay.createEndpoint('local', { name: 'x', verification: { ...githubProfile, template: '{timestamp}' } }))
      expect(badTemplate).toBeInstanceOf(WebhookEndpointError)
      expect(badTemplate).toMatchObject({ statusCode: 400, message: 'Invalid verification profile: template is required and must include {body}' })
      expect(await refusal(relay.createEndpoint('local', { name: 'x', filterExp: 'body.a.matches("x+")' })))
        .toMatchObject({ statusCode: 400, message: expect.stringContaining('Invalid filter expression: matches() is not supported') })
      expect(await refusal(relay.createEndpoint('local', { name: 'x', filterExp: 'body.a +' })))
        .toMatchObject({ statusCode: 400, message: expect.stringContaining('Invalid filter expression: invalid CEL expression') })
      expect(await refusal(relay.createEndpoint('local', { name: '   ' }))).toMatchObject({ statusCode: 400, message: 'name is required' })
      expect(await refusal(relay.createEndpoint('local', {
        name: 'teams', verification: { algorithm: 'microsoft-teams', app_id: 'not-a-guid', tenant_id: 'x' } as never,
      }))).toMatchObject({ statusCode: 400, message: 'Invalid verification profile: Microsoft Teams app_id must be a GUID' })
      expect(store.records.size).toBe(0)
    })

    it('limits active endpoints; disabled ones free their place', async () => {
      await startRelay({ maxActiveEndpoints: 2 })
      const first = await relay.createEndpoint('local', { name: 'a' })
      await relay.createEndpoint('local', { name: 'b' })
      const refused = await relay.createEndpoint('local', { name: 'c' }).catch((error: unknown) => error)
      expect(isEndpointLimitError(refused)).toBe(true)
      expect(refused).toMatchObject({ statusCode: 409 })
      await relay.disableEndpoint('local', first.id)
      await expect(relay.createEndpoint('local', { name: 'c' })).resolves.toMatchObject({ name: 'c' })
    })

    it('updates name, verification and filter; null clears; nothing to change is refused', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a', filterExp: 'true' })
      const updated = await relay.updateEndpoint('local', id, { name: 'b', verification: slackProfile, filterExp: null })
      expect(updated).toMatchObject({ name: 'b', filter_exp: null, verification: { header: 'x-slack-signature', has_secret: true } })
      expect(store.records.get(id)?.verification).toEqual(slackProfile)
      expect((await relay.updateEndpoint('local', id, { verification: null })).verification).toBeNull()
      await expect(relay.updateEndpoint('local', id, {})).rejects.toMatchObject({ statusCode: 400 })
      await expect(relay.updateEndpoint('local', 'whep_00000000-0000-4000-8000-000000000000', { name: 'x' })).rejects.toMatchObject({ statusCode: 404 })
      await expect(relay.updateEndpoint('local', id, { filterExp: 'body.a.matches("x")' })).rejects.toMatchObject({ statusCode: 400 })
    })

    it('stops accepting deliveries at a disabled endpoint, answering exactly as for an unknown one', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      expect((await post(id, { a: 1 })).status).toBe(200)
      await relay.disableEndpoint('local', id)
      const disabled = await post(id, { a: 1 })
      const unknown = await post('whep_00000000-0000-4000-8000-000000000000', { a: 1 })
      expect(disabled.status).toBe(404)
      expect(await disabled.text()).toBe(await unknown.text())
      await expect(relay.disableEndpoint('local', id)).resolves.toBeUndefined()
      await expect(relay.disableEndpoint('local', 'whep_00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ statusCode: 404 })
    })

    it('refuses to mint while it cannot receive, but takes an endpoint down whenever asked', async () => {
      createRelay()
      await expect(relay.createEndpoint('local', { name: 'a' })).rejects.toEqual(new WebhookRelayUnavailableError('stopped'))
      listener.state.fail = 1
      await relay.start()
      await expect(relay.createEndpoint('local', { name: 'a' })).rejects.toEqual(new WebhookRelayUnavailableError('listener_unavailable'))
      await expect(relay.listEndpointEvents('local', 'whep_x')).rejects.toBeInstanceOf(WebhookRelayUnavailableError)
      store.records.set('whep_00000000-0000-4000-8000-000000000001', {
        id: 'whep_00000000-0000-4000-8000-000000000001', scope: 'local', name: 'a', status: 'active', verification: null,
        filterExp: null, createdAt: '2026-01-01T00:00:00.000Z', disabledAt: null,
      })
      await relay.disableEndpoint('local', 'whep_00000000-0000-4000-8000-000000000001')
      expect(store.records.get('whep_00000000-0000-4000-8000-000000000001')?.status).toBe('disabled')
    })
  })

  describe('delivery', () => {
    it('hands a verified delivery to the consumer that owns the endpoint, with the platform envelope', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('sub_a', { name: 'slack', verification: slackProfile })
      const c = consumer([id], undefined, 'sub_a')
      relay.register(c)
      const body = JSON.stringify({ type: 'event_callback', event_id: 'Ev1' })
      const response = await post(id, body, slackHeaders(body))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      await settle()
      const [event] = offered(c)
      expect(event).toMatchObject({ endpointId: id, type: 'CUSTOM_WEBHOOK', createdAt: '2026-12-04T12:00:00.000Z' })
      expect(event.id).toMatch(/^whe_[0-9a-f-]{36}$/)
      expect(event.payload).toMatchObject({
        kind: 'event', verified: true, method: 'POST', url: `${PUBLIC_URL}/hooks/${id}`, body, body_encoding: 'utf8',
        content_type: 'application/json', received_at: '2026-12-04T12:00:00.000Z',
      })
      expect(relay.snapshot().lastClaimAt).toBe('2026-12-04T12:00:00.000Z')
    })

    it('accepts a delivery whether or not the proxy in front strips the public URL\'s path', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      const c = consumer([id])
      relay.register(c)
      expect((await post(id, { n: 1 }, {}, `/hooks/${id}`)).status).toBe(200)
      expect((await post(id, { n: 2 }, {}, `/gamut/hooks/${id}`)).status).toBe(200)
      expect((await post(id, { n: 3 }, {}, `/other/hooks/${id}`)).status).toBe(404)
      await settle()
      expect(offered(c)).toHaveLength(2)
    })

    it('rejects a bad signature with 401 and delivers nothing', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'slack', verification: slackProfile })
      const c = consumer([id])
      relay.register(c)
      const body = JSON.stringify({ type: 'event_callback' })
      expect((await post(id, body, slackHeaders('{"tampered":true}'))).status).toBe(401)
      expect((await post(id, body)).status).toBe(401)
      // Replayed outside Slack's 5-minute window.
      expect((await post(id, body, slackHeaders(body, Math.floor(Date.now() / 1000) - 600))).status).toBe(401)
      await settle()
      expect(c.accept).not.toHaveBeenCalled()
      expect((await relay.listEndpointEvents('local', id)).events).toHaveLength(0)
    })

    it('goes only to the consumer in the scope that minted the endpoint, as platform claims do', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('sub_a', { name: 'a' })
      const owner = consumer([id], undefined, 'sub_a')
      const other = consumer([id], undefined, 'sub_b')
      relay.register(other)
      relay.register(owner)
      await post(id, { n: 1 })
      await settle()
      expect(offered(owner)).toHaveLength(1)
      expect(other.accept).not.toHaveBeenCalled()
    })

    it('keeps deliveries that arrive before any consumer registers, and hands them over in order', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      for (let n = 1; n <= 3; n++) expect((await post(id, { n })).status).toBe(200)
      expect((await relay.listEndpointEvents('local', id)).events.map((event) => event.status)).toEqual(['pending', 'pending', 'pending'])

      const c = consumer([id])
      relay.register(c)
      await settle()
      expect(offered(c).map((event) => JSON.parse((event.payload as { body: string }).body).n)).toEqual([1, 2, 3])
      expect((await relay.listEndpointEvents('local', id)).events.map((event) => event.status)).toEqual(['consumed', 'consumed', 'consumed'])
    })

    it('offers a retried event again after its backoff, and the rest keep flowing', async () => {
      await startRelay({ retryDelaysMs: [5_000] })
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      const results: RelayAcceptResult[] = ['retry', 'accepted', 'accepted']
      const c = consumer([id], async () => results.shift()!)
      relay.register(c)
      await post(id, { n: 1 })
      await settle()
      await post(id, { n: 2 })
      await settle()
      expect(c.accept).toHaveBeenCalledTimes(2)
      const events = (await relay.listEndpointEvents('local', id)).events
      expect(events.map((event) => event.status)).toEqual(['consumed', 'claimed'])

      await vi.advanceTimersByTimeAsync(5_000)
      await settle()
      expect(c.accept).toHaveBeenCalledTimes(3)
      expect((await relay.listEndpointEvents('local', id)).events.map((event) => event.status)).toEqual(['consumed', 'consumed'])
    })

    it('treats a consumer that throws as a retry', async () => {
      await startRelay({ retryDelaysMs: [1_000] })
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      let calls = 0
      const c = consumer([id], async () => {
        if (++calls === 1) throw new Error('boom')
        return 'accepted'
      })
      relay.register(c)
      await post(id, { n: 1 })
      await settle()
      await vi.advanceTimersByTimeAsync(1_000)
      await settle()
      expect(c.accept).toHaveBeenCalledTimes(2)
    })

    it('logs filtered deliveries without delivering them, and lets errors fail open', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a', filterExp: 'body.action == "opened"' })
      const c = consumer([id])
      relay.register(c)
      expect((await post(id, { action: 'closed' })).status).toBe(200)
      expect((await post(id, { action: 'opened' })).status).toBe(200)
      expect((await post(id, 'not json')).status).toBe(200)
      await settle()
      expect(offered(c).map((event) => (event.payload as { body: string }).body)).toEqual(['{"action":"opened"}', 'not json'])
      const { events, filterExp } = await relay.listEndpointEvents('local', id)
      expect(filterExp).toBe('body.action == "opened"')
      expect(events.map((event) => [event.status, event.filter?.outcome])).toEqual([
        ['consumed', 'error'], ['consumed', 'passed'], ['filtered', 'filtered'],
      ])
    })

    it('answers registration handshakes itself and still hands them on, as the platform does', async () => {
      await startRelay()
      // A Slack app checks its request URL before its signing secret is known.
      const { id } = await relay.createEndpoint('local', { name: 'slack', verification: slackProfile })
      const c = consumer([id])
      relay.register(c)
      const response = await post(id, { type: 'url_verification', challenge: '<script>3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P</script>' })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await response.text()).toBe('<script>3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P</script>')
      const graph = await relay.handleRequest(new Request(`http://127.0.0.1/hooks/${id}?validationToken=abc%20def`, { method: 'POST' }))
      expect(await graph.text()).toBe('abc def')
      await settle()
      expect(offered(c).map((event) => (event.payload as { kind: string; handshake_type: string }))).toMatchObject([
        { kind: 'handshake', handshake_type: 'slack_url_verification', verified: false },
        { kind: 'handshake', handshake_type: 'msgraph_validation_token', verified: false },
      ])
    })

    it('answers 429 once an endpoint is over its rate limit', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      admitted = false
      const response = await post(id, { a: 1 })
      expect(response.status).toBe(429)
      expect((await relay.listEndpointEvents('local', id)).events).toHaveLength(0)
    })

    it('admits deliveries when the rate limiter itself fails', async () => {
      await startRelay({}, { admit: async () => { throw new Error('app state down') } })
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      expect((await post(id, { a: 1 })).status).toBe(200)
    })

    it('holds deliveries for a consumer whose queue is full and hands them over as it drains, in order', async () => {
      await startRelay({ maxConsumerBacklog: 2 })
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      const c = consumer([id], async () => {
        await gate
        return 'accepted'
      })
      relay.register(c)
      for (let n = 1; n <= 4; n++) expect((await post(id, { n })).status).toBe(200)
      // Its queue is full and as many wait behind it: the sender retries this one.
      expect((await post(id, { n: 5 })).status).toBe(503)
      await settle()
      expect((await relay.listEndpointEvents('local', id)).events.map((event) => event.status).reverse())
        .toEqual(['claimed', 'claimed', 'pending', 'pending'])

      release()
      await settle()
      expect(offered(c).map((event) => JSON.parse((event.payload as { body: string }).body).n)).toEqual([1, 2, 3, 4])
      expect((await post(id, { n: 6 })).status).toBe(200)
    })

    it('tells senders to retry once nothing can take more, and accepts again when there is room', async () => {
      await startRelay({ maxPending: 2 })
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      expect((await post(id, { n: 1 })).status).toBe(200)
      expect((await post(id, { n: 2 })).status).toBe(200)
      const full = await post(id, { n: 3 })
      expect(full.status).toBe(503)
      expect(full.headers.get('retry-after')).toBe('60')
      relay.register(consumer([id]))
      await settle()
      expect((await post(id, { n: 4 })).status).toBe(200)
    })

    it('shares a byte budget across endpoints until settlement or expiry', async () => {
      await startRelay({ maxQueuedBytes: 6_000, pendingTtlMs: 60_000 })
      const a = await relay.createEndpoint('local', { name: 'First' })
      const b = await relay.createEndpoint('local', { name: 'Second' })
      const body = 'x'.repeat(2_000)
      expect((await post(a.id, body)).status).toBe(200)
      expect((await post(b.id, body)).status).toBe(503)
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      relay.register(consumer([a.id], async () => {
        await gate
        return 'accepted'
      }))
      await settle()
      expect((await post(a.id, body)).status).toBe(503)
      release()
      await settle()
      expect((await post(b.id, body)).status).toBe(200)
      await vi.advanceTimersByTimeAsync(61_000)
      expect((await post(a.id, body)).status).toBe(200)
    })

    it('drops deliveries no consumer took within the pending lifetime', async () => {
      await startRelay({ pendingTtlMs: 60_000 })
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      await post(id, { n: 1 })
      await vi.advanceTimersByTimeAsync(61_000)
      await post(id, { n: 2 })
      const c = consumer([id])
      relay.register(c)
      await settle()
      expect(offered(c).map((event) => JSON.parse((event.payload as { body: string }).body).n)).toEqual([2])
    })

    it('still delivers what it handed a consumer that lets go, and keeps later deliveries for the next one', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      const first = consumer([id], async () => {
        await gate
        return 'accepted'
      }, 'local', 'integration:1')
      const handle = relay.register(first)
      await post(id, { n: 1 })
      await settle()
      handle.dispose()
      await post(id, { n: 2 })
      release()
      await settle()
      expect(offered(first)).toHaveLength(1)

      const next = consumer([id], undefined, 'local', 'integration:1')
      relay.register(next)
      await settle()
      expect(offered(next).map((event) => JSON.parse((event.payload as { body: string }).body).n)).toEqual([2])
    })

    it('reports endpoints a consumer registered that this relay never minted', async () => {
      await startRelay()
      relay.register(consumer(['ti_composio_trigger', 'whep_00000000-0000-4000-8000-00000000abcd']))
      await settle()
      const warnings = vi.mocked(console.warn).mock.calls.map(([line]) => String(line))
      expect(warnings.some((line) => line.includes('ti_composio_trigger') && line.includes('Composio trigger events reach only the platform relay'))).toBe(true)
      expect(warnings.some((line) => line.includes('whep_00000000-0000-4000-8000-00000000abcd'))).toBe(true)
    })
  })

  describe('public URL check', () => {
    /** A fetch that reaches this relay's listener, as the public URL would. */
    const throughListener: typeof fetch = async (input) => relay.handleRequest(new Request(String(input)))

    it('passes when the URL reaches this listener, which recognizes each code once', async () => {
      await startRelay()
      const result = await relay.testPublicUrl(throughListener)
      expect(result).toMatchObject({ ok: true, url: `${PUBLIC_URL}/hooks/_probe` })
      const replay = await relay.handleRequest(new Request(`http://127.0.0.1/hooks/_probe?nonce=nonce-1`))
      expect(await replay.json()).toEqual({ ok: true, service: 'gamut-webhook-relay', probe: 'unknown' })
      expect(replay.headers.get('cache-control')).toBe('no-store')
    })

    it('answers the probe under the public URL\'s path too, and only to GET', async () => {
      await startRelay()
      const nonce = await probes.issue()
      const post = await relay.handleRequest(new Request(`http://127.0.0.1/gamut/hooks/_probe?nonce=${nonce}`, { method: 'POST', body: '{}' }))
      expect(post.status).toBe(404)
      const get = await relay.handleRequest(new Request(`http://127.0.0.1/gamut/hooks/_probe?nonce=${nonce}`))
      expect(await get.json()).toMatchObject({ probe: 'recognized' })
    })

    it('fails, saying why, when something else answers or nothing does', async () => {
      await startRelay()
      const otherGamut: typeof fetch = async () => Response.json({ ok: true, service: 'gamut-webhook-relay', probe: 'unknown' })
      expect(await relay.testPublicUrl(otherGamut)).toMatchObject({ ok: false, reason: 'other_host', detail: expect.stringContaining('not this host') })
      const otherServer: typeof fetch = async () => new Response('<html>hello</html>', { headers: { 'content-type': 'text/html' } })
      expect(await relay.testPublicUrl(otherServer)).toMatchObject({ ok: false, reason: 'other_host' })
      const badGateway: typeof fetch = async () => new Response('tunnel down', { status: 530 })
      expect(await relay.testPublicUrl(badGateway)).toMatchObject({ ok: false, reason: 'unexpected_status', detail: 'The URL answered HTTP 530.' })
      const redirect: typeof fetch = async () => new Response(null, { status: 301, headers: { location: 'https://elsewhere.test' } })
      expect(await relay.testPublicUrl(redirect)).toMatchObject({ ok: false, reason: 'unexpected_status', detail: expect.stringContaining('redirect') })
      const refused: typeof fetch = async () => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND hooks.example.test') }) }
      expect(await relay.testPublicUrl(refused)).toMatchObject({ ok: false, reason: 'unreachable', detail: 'fetch failed: getaddrinfo ENOTFOUND hooks.example.test' })
      const slow: typeof fetch = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') }
      expect(await relay.testPublicUrl(slow)).toMatchObject({ ok: false, reason: 'timeout' })
    })

    it('says the listener is down instead of fetching anything', async () => {
      listener.state.fail = 1
      await startRelay()
      const fetchSpy = vi.fn<typeof fetch>()
      expect(await relay.testPublicUrl(fetchSpy)).toMatchObject({ ok: false, reason: 'listener_down', detail: expect.stringContaining('EADDRINUSE') })
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('inspection', () => {
    it('lists recent deliveries newest first, with capped body previews', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      await post(id, { first: true })
      await post(id, JSON.stringify({ big: 'x'.repeat(5000) }))
      const { events } = await relay.listEndpointEvents('local', id, 1)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ kind: 'event', verified: false, method: 'POST', body_truncated: true, status: 'pending' })
      expect(events[0].body).toHaveLength(2048)
      await expect(relay.listEndpointEvents('local', 'whep_00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ statusCode: 404 })
    })

    it('dry-runs a filter against recent deliveries without changing the endpoint', async () => {
      await startRelay()
      const { id } = await relay.createEndpoint('local', { name: 'a' })
      await post(id, { type: 'url_verification', challenge: 'c' })
      await post(id, { action: 'opened' })
      await post(id, { action: 'closed' })
      await post(id, { other: true })
      const result = await relay.testEndpointFilter('local', id, 'body.action == "opened"')
      expect(result).toMatchObject({
        filter_exp: 'body.action == "opened"',
        evaluated: 4,
        summary: { passed: 1, filtered: 1, error: 1, skipped: 1 },
      })
      expect(store.records.get(id)?.filterExp).toBeNull()
      await expect(relay.testEndpointFilter('local', id, 'body.a.matches("x")')).rejects.toMatchObject({ statusCode: 400 })
    })
  })
})

describe('LocalWebhookRelayService over a real listener', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  it('receives over HTTP on its own port and closes it on stop', async () => {
    relay = new LocalWebhookRelayService(
      { publicUrl: 'https://hooks.example.test', port: 0, host: '127.0.0.1' },
      { store, inbound: { mode: 'port', listen: listenForWebhooks }, teamsKeys: noTeamsKeys, probes, admit: async () => true, detach: (fn) => fn() },
    )
    registerTasks(relay)
    await relay.start()
    const port = relay.listenerAddress()!.port
    expect(port).toBeGreaterThan(0)

    const { id } = await relay.createEndpoint('local', { name: 'github', verification: githubProfile })
    const received: RelayEvent[] = []
    relay.register({ id: 'c', scope: 'local', endpointIds: [id], accept: async (events) => {
      received.push(...events)
      return 'accepted'
    } })

    const body = JSON.stringify({ ref: 'refs/heads/main', zen: 'Keep it logically awesome.' })
    const signature = `sha256=${createHmac('sha256', GITHUB_SECRET).update(body).digest('hex')}`
    const ok = await fetch(`http://127.0.0.1:${port}/hooks/${id}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature, 'x-github-event': 'push' }, body,
    })
    expect(ok.status).toBe(200)
    const bad = await fetch(`http://127.0.0.1:${port}/hooks/${id}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' }, body,
    })
    expect(bad.status).toBe(401)
    const tooLarge = await fetch(`http://127.0.0.1:${port}/hooks/${id}`, { method: 'POST', body: 'x'.repeat(1_000_001) })
    expect(tooLarge.status).toBe(413)

    // The public URL check, over real HTTP: the listener recognizes the code this relay issued.
    expect(await probePublicUrl(`http://127.0.0.1:${port}`, probes)).toMatchObject({ ok: true, url: `http://127.0.0.1:${port}/hooks/_probe` })

    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(received[0].payload).toMatchObject({ verified: true, headers: { 'x-github-event': 'push' }, url: `https://hooks.example.test/hooks/${id}` })

    await relay.stop()
    expect(relay.listenerAddress()).toBeNull()
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow()
  })
})
