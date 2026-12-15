// @libsql-must-pass
/**
 * `/api/webhook-relay`: the status everyone reads, and Settings → Webhook
 * Relay, which only an admin reads and changes. The settings run for real on
 * a test database; the relay is the real switchable one, building a real
 * local relay whose listener is captured instead of opened.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { webhookTriggers } from '@shared/lib/db/schema'
import type { WebhookRelaySettingsResponse } from '@shared/lib/webhook-relay/settings-schema'
import type { SwitchableWebhookRelay } from '@shared/lib/webhook-relay'

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))

const session = vi.hoisted(() => ({ user: { id: 'u1', role: 'admin' as string } }))
vi.mock('../middleware/auth', async (original) => ({
  ...(await original<typeof import('../middleware/auth')>()),
  Authenticated: () => async (c: { set: (key: never, value: never) => void }, next: () => Promise<void>) => {
    c.set('user' as never, session.user as never)
    return next()
  },
}))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ getPlatformAccessToken: async () => null }))
vi.mock('@shared/lib/agent-integrations/relay-transport', () => ({ countIntegrationsWithWebhooks: async () => 2 }))

const relays = vi.hoisted(() => ({ front: null as SwitchableWebhookRelay | null }))
vi.mock('@shared/lib/webhook-relay', async (importOriginal) => {
  const original = await importOriginal<typeof import('@shared/lib/webhook-relay')>()
  return { ...original, getWebhookRelay: () => relays.front, switchableWebhookRelay: () => relays.front }
})

import { getSettings } from '@shared/lib/config/settings'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { SwitchableWebhookRelay as Switchable, resolveCurrentWebhookRelay } from '@shared/lib/webhook-relay'
import { createFakeWebhookRelay } from '@shared/lib/webhook-relay/testing/fake-webhook-relay'
import { LocalWebhookRelayService } from '@shared/lib/webhook-relay/local/local-webhook-relay-service'
import type { LocalWebhookEndpoint } from '@shared/lib/webhook-relay/local/endpoint-schema'
import { UnavailableWebhookRelayService } from '@shared/lib/webhook-relay/unavailable-webhook-relay-service'
import routes from './webhook-relay'

const app = new Hono().route('/api/webhook-relay', routes)

/** The local relay as the host builds it, minus the port: its request handler is reached directly. */
function localRelay(config: { publicUrl: string; port: number; host: string }): LocalWebhookRelayService {
  const issued = new Set<string>()
  return new LocalWebhookRelayService(config, {
    store: {
      get: async () => null as LocalWebhookEndpoint | null,
      create: async () => true,
      update: async () => null,
      countActive: async () => 0,
    },
    inbound: { mode: 'port', listen: async (options) => ({ host: options.host, port: options.port, close: async () => {} }) },
    teamsKeys: { getKey: async () => { throw new Error('no keys') }, endorsementsOf: () => [] },
    probes: {
      issue: async () => {
        const nonce = `n${issued.size + 1}`
        issued.add(nonce)
        return nonce
      },
      recognize: async (nonce) => issued.delete(nonce),
    },
    admit: async () => true,
    detach: (fn) => fn(),
  })
}

function newFront(): SwitchableWebhookRelay {
  return new Switchable({
    resolve: resolveCurrentWebhookRelay,
    disableLocal: async () => false,
    fallback: () => ({ source: 'default', selection: { provider: 'platform' } }),
    build: (selection) => {
      if (selection.provider === 'local') return localRelay(selection.config)
      if (selection.provider === 'platform') return Object.assign(createFakeWebhookRelay(), { start: () => {}, stop: () => {} })
      return new UnavailableWebhookRelayService('not_configured')
    },
    registerTasks: () => {},
  })
}

function put(body: unknown) {
  return app.request('/api/webhook-relay/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

async function settings(): Promise<WebhookRelaySettingsResponse> {
  const res = await app.request('/api/webhook-relay/settings')
  expect(res.status).toBe(200)
  return res.json()
}

beforeEach(async () => {
  vi.stubEnv('AUTH_MODE', 'true')
  vi.stubEnv('WEBHOOK_RELAY_PROVIDER', '')
  session.user = { id: 'a1', role: 'admin' }
  handle = await createTestDatabase()
  relays.front = newFront()
  await relays.front.start()
  vi.mocked(trackServerEvent).mockClear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  await relays.front?.stop()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await handle.close()
})

describe('GET /api/webhook-relay', () => {
  it('returns which relay runs and its status, without the last error', async () => {
    session.user = { id: 'u1', role: 'user' }
    const res = await app.request('/api/webhook-relay')
    expect(await res.json()).toEqual({ kind: 'platform', available: true, unavailableReason: null, transport: 'realtime', lastClaimAt: null })
  })
})

describe('Settings → Webhook Relay', () => {
  it('is an admin\'s', async () => {
    session.user = { id: 'u1', role: 'user' }
    expect((await app.request('/api/webhook-relay/settings')).status).toBe(403)
    expect((await put({ provider: 'none' })).status).toBe(403)
    expect((await app.request('/api/webhook-relay/test', { method: 'POST' })).status).toBe(403)
  })

  it('describes the platform relay by default, with what depends on the relay', async () => {
    expect(await settings()).toMatchObject({
      provider: 'platform',
      source: 'default',
      configError: null,
      status: { kind: 'platform', available: true },
      local: { publicUrl: null, port: 47901, host: '0.0.0.0' },
      listener: { mode: 'port', address: null },
      platform: { connected: false },
      dependents: { webhookTriggers: 0, integrations: 2 },
    })
  })

  it('counts active and paused Composio triggers only when leaving the platform relay', async () => {
    const base = { agentSlug: 'agent', prompt: 'Handle the event', createdAt: new Date() }
    const email = { ...base, triggerType: 'GMAIL_NEW_EMAIL', connectedAccountId: 'account' }
    await handle.db.insert(webhookTriggers).values([
      { ...email, id: 'active', composioTriggerId: 'ti_active' },
      { ...email, id: 'paused', composioTriggerId: 'ti_paused', status: 'paused' },
      { ...email, id: 'cancelled', composioTriggerId: 'ti_cancelled', status: 'cancelled' },
      { ...email, id: 'failed', composioTriggerId: 'ti_failed', status: 'failed' },
      { ...base, id: 'custom', kind: 'custom', triggerType: 'CUSTOM_WEBHOOK', composioTriggerId: 'whep_custom' },
    ])

    expect((await settings()).dependents.webhookTriggers).toBe(3)
    expect((await put({ provider: 'local', publicUrl: 'https://hooks.example.test' })).status).toBe(200)
    expect((await settings()).dependents.webhookTriggers).toBe(1)
  })

  it('switches to this host receiving webhooks, saving the URL as endpoints will carry it', async () => {
    const res = await put({ provider: 'local', publicUrl: ' https://hooks.example.test/gamut/ ', port: 9010, host: '127.0.0.1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      provider: 'local',
      source: 'settings',
      status: { kind: 'local', available: true, transport: 'direct' },
      local: { publicUrl: 'https://hooks.example.test/gamut', port: 9010, host: '127.0.0.1' },
      listener: { mode: 'port', address: { host: '127.0.0.1', port: 9010 } },
    })
    expect((await getSettings()).webhookRelay).toEqual({ provider: 'local', publicUrl: 'https://hooks.example.test/gamut', port: 9010, host: '127.0.0.1' })
    expect(trackServerEvent).toHaveBeenCalledWith('webhook_relay_changed', { provider: 'local' })

    // Saving the same choice again changes nothing.
    vi.mocked(trackServerEvent).mockClear()
    expect((await put({ provider: 'local', publicUrl: 'https://hooks.example.test/gamut', port: 9010, host: '127.0.0.1' })).status).toBe(200)
    expect(trackServerEvent).not.toHaveBeenCalled()
  })

  it('keeps what was saved for this host when switching away, to start from it next time', async () => {
    await put({ provider: 'local', publicUrl: 'https://hooks.example.test' })
    const res = await put({ provider: 'none', publicUrl: 'https://hooks.example.test' })
    expect(await res.json()).toMatchObject({
      provider: 'none',
      status: { kind: 'unavailable', unavailableReason: 'not_configured' },
      local: { publicUrl: 'https://hooks.example.test' },
    })
  })

  it('rejects a failed listener and restores the previous choice', async () => {
    const listen = vi.spyOn(LocalWebhookRelayService.prototype, 'snapshot')
    listen.mockReturnValue({ available: false, unavailableReason: 'listener_unavailable', transport: 'idle', lastError: 'Port in use', lastClaimAt: null })
    const res = await put({ provider: 'local', publicUrl: 'https://hooks.example.test' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Port in use' })
    expect((await settings()).provider).toBe('platform')
    expect((await getSettings()).webhookRelay).toBeUndefined()
  })

  it('refuses this host without a usable public URL, changing nothing', async () => {
    const missing = await put({ provider: 'local' })
    expect(missing.status).toBe(400)
    expect((await missing.json()).error).toContain('public URL')
    const bad = await put({ provider: 'local', publicUrl: 'ftp://hooks.example.test' })
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toBe('The public URL must be an http(s) URL')
    expect((await put({ provider: 'local', publicUrl: 'https://h.test', port: 0 })).status).toBe(400)
    expect((await put({ provider: 'local', publicUrl: 'https://h.test', extra: true })).status).toBe(400)
    expect((await getSettings()).webhookRelay).toBeUndefined()
    expect((await settings()).status.kind).toBe('platform')
  })

  it('can\'t change a relay the environment chooses, and says so', async () => {
    vi.stubEnv('WEBHOOK_RELAY_PROVIDER', 'none')
    await relays.front!.reconfigure()
    expect(await settings()).toMatchObject({ provider: 'none', source: 'environment' })
    const res = await put({ provider: 'platform' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('WEBHOOK_RELAY_PROVIDER')
  })

  it('reports a misconfigured environment instead of running another relay', async () => {
    vi.stubEnv('WEBHOOK_RELAY_PROVIDER', 'local')
    await relays.front!.reconfigure()
    expect(await settings()).toMatchObject({
      provider: 'local',
      source: 'environment',
      configError: expect.stringContaining('WEBHOOK_RELAY_PUBLIC_URL'),
      status: { kind: 'unavailable', unavailableReason: 'not_configured' },
    })
  })

  it('tests the public URL against this host\'s listener', async () => {
    expect(await (await app.request('/api/webhook-relay/test', { method: 'POST' })).json()).toMatchObject({ ok: false, reason: 'not_local' })

    await put({ provider: 'local', publicUrl: 'https://hooks.example.test' })
    const running = relays.front!.current() as LocalWebhookRelayService
    // The public URL reaches this listener.
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => running.handleRequest(new Request(String(input))))
    expect(await (await app.request('/api/webhook-relay/test', { method: 'POST' })).json())
      .toMatchObject({ ok: true, url: 'https://hooks.example.test/hooks/_probe' })
    // It reaches something else.
    vi.stubGlobal('fetch', async () => new Response('Bad gateway', { status: 502 }))
    expect(await (await app.request('/api/webhook-relay/test', { method: 'POST' })).json())
      .toMatchObject({ ok: false, reason: 'unexpected_status' })
  })
})
