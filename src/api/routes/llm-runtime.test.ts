// @libsql-must-pass
import Anthropic from '@anthropic-ai/sdk'
import { createServer } from 'node:http'
import { issueLaunch } from '@shared/lib/llm-provider/launch-binding'
import { eq } from 'drizzle-orm'
import { llmConnections } from '@shared/lib/db/schema'
import { connectionConfigSchema } from '@shared/lib/llm-provider/connection-schema'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { Hono, type MiddlewareHandler } from 'hono'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import type { AppSettings } from '@shared/lib/config/settings'

const state = vi.hoisted(() => ({
  db: null as TestDatabase['db'] | null,
  settings: {} as AppSettings,
  currentId: '',
  recordRuntime: vi.fn(async (_sessionId: string, _runtime: unknown) => {}),
}))
vi.mock('@shared/lib/db', () => ({
  get db() {
    return state.db
  },
}))
vi.mock('@shared/lib/config/settings', async (original) => ({
  ...(await original<typeof import('@shared/lib/config/settings')>()),
  getSettings: () => state.settings,
  getEffectiveModels: () => ({ agentModel: 'model', summarizerModel: 'model' }),
  mutateSettings: (change: (s: AppSettings) => void) => change(state.settings),
}))
vi.mock('@shared/lib/platform-attribution/container-token', () => ({ getPlatformContainerToken: async () => 'platform-fixture' }))
vi.mock('@shared/lib/platform-auth/config', () => ({ getPlatformProxyBaseUrl: () => 'https://platform.example' }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({
  platformAuthStatusFrom: () => ({ connected: false }),
  platformAccessTokenFrom: () => 'platform-fixture',
  getPlatformAccessToken: () => undefined,
}))
vi.mock('../middleware/auth', () => ({
  IsAgent: (): MiddlewareHandler => async (c, next) => {
    if (c.req.header('Authorization') !== 'Bearer agent-test-token')
      return c.json({ error: 'Unauthorized' }, 401)
    c.set('agentSlug' as never, 'alpha' as never)
    return next()
  },
}))
vi.mock('@shared/lib/agent-actor', () => ({
  agents: {
    get: async () => ({ name: 'Research Agent' }),
    require: () => ({
      sessions: {
        isKnown: async (id: string) => id === 'own-session',
        metadata: async (id: string) => ['own-session', 'removed-session'].includes(id) ? { model: 'model', llmProviderId: state.currentId } : null,
        recordRuntime: state.recordRuntime,
      },
      config: { get: async () => ({}) },
    }),
  },
}))
import routes from './llm-runtime'
import { saveConnection, setGlobalSelection, resolveConnectionSelection } from '@shared/lib/llm-provider/connections'
import { connectionRuntime } from '@shared/lib/llm-provider/connection-runtime'

let handle: TestDatabase
const app = new Hono().route('/runtime', routes)
function request(operation: string, body: unknown, token = 'agent-test-token') {
  return app.request(`/runtime/${operation}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
}
beforeEach(async () => {
  handle = await createTestDatabase()
  state.db = handle.db
  state.settings = { llmLegacyProviderId: 'imported' } as AppSettings
  state.currentId = await saveConnection(
    {
      name: 'Account',
      provider: 'generic',
      config: {
        apiKeys: { genericApiKey: 'static-key', genericBaseUrl: 'https://test.example' },
      },
      modelOverrides: [{ id: 'model', label: 'Test model', supportedEfforts: ['low'] }],
    },
    { userId: null, admin: true }
  )
  await setGlobalSelection('default', { llmProviderId: state.currentId, model: 'model' })
})
afterEach(async () => handle.close())

it('scopes resolution to the authenticated agent session and rejects arbitrary account nomination', async () => {
  expect((await request('resolve', { sessionId: 'own-session' }, 'wrong')).status).toBe(401)
  expect((await request('resolve', { sessionId: 'another-agent-session' })).status).toBe(404)
  expect(
    (await request('resolve', { sessionId: 'own-session', llmProviderId: 'other-account' }))
      .status
  ).toBe(409)
  const response = await request('resolve', { sessionId: 'own-session' })
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({
    llmProviderId: state.currentId,
    model: 'model',
    hostProxy: true, env: { ANTHROPIC_AUTH_TOKEN: '' },
  })
  // The session's agent keeps only the runtime's non-secret facts.
  expect(state.recordRuntime).toHaveBeenLastCalledWith('own-session', { provider: expect.any(String) })
})


it('prewarms the authenticated agent default without accepting a nominated provider', async () => {
  expect((await request('prewarm', {}, 'wrong')).status).toBe(401)
  const res = await request('prewarm', { llmProviderId: 'other-account', model: 'other-model' })
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(await res.json()).toMatchObject({ llmProviderId: state.currentId, model: 'model' })
})


it.each([
  { name: 'direct', base: undefined, subscription: false, firstParty: true },
  { name: 'explicit Anthropic URL', base: 'https://api.anthropic.com/', subscription: false, firstParty: true },
  { name: 'Claude subscription', base: undefined, subscription: true, firstParty: true },
  { name: 'gateway', base: 'https://api.anthropic.com.gateway.example/proxy', subscription: false, firstParty: false },
])('preserves $name CLI features while keeping provider credentials in the app', async ({ base, subscription, firstParty }) => {
  const provider = subscription ? 'claude-subscription' : 'anthropic'
  const credential = subscription ? 'sk-ant-oat01-fixture' : 'fixture-key'
  const apiKeys = subscription ? { claudeSubscriptionToken: credential } : { anthropicApiKey: credential }
  await handle.db.update(llmConnections).set({ provider, config: JSON.stringify(connectionConfigSchema.parse({
    apiKeys, runtimeEnv: base ? { ANTHROPIC_BASE_URL: base } : {},
  })) }).where(eq(llmConnections.id, state.currentId)).run()

  for (const operation of ['resolve', 'prewarm']) {
    const response = await request(operation, operation === 'resolve' ? { sessionId: 'own-session' } : {})
    const runtime = await response.json()
    expect(runtime.hostProxy).toBe(true)
    expect(JSON.stringify(runtime)).not.toContain(credential)
    expect(runtime.env.ANTHROPIC_BASE_URL).toBe('')
    expect(runtime.env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBe(firstParty ? '1' : '')
    expect(runtime.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe(subscription ? '1h' : undefined)
  }

  const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
  try {
    const betas = ['claude-code-20250219']
    if (firstParty) betas.push('prompt-caching-scope-2026-01-05')
    if (subscription) betas.push('extended-cache-ttl-2025-04-11')
    const cache = subscription ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
    const content = [{ type: 'text', text: 'Hello', cache_control: cache }]
    const body = { model: 'model', messages: [{ role: 'user', content }] }
    const response = await app.request('/runtime/s/own-session/v1/messages?beta=true', {
      method: 'POST',
      headers: { authorization: 'Bearer agent-test-token', 'x-gamut-connection': state.currentId, 'anthropic-beta': betas.join(',') },
      body: JSON.stringify(body),
    })
    expect(response.status).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
    const [url, init] = upstream.mock.calls[0]
    expect(String(url)).toBe(`${base?.replace(/\/$/, '') ?? 'https://api.anthropic.com'}/v1/messages?beta=true`)
    expect(init?.redirect).toBe('error')
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe(subscription ? `Bearer ${credential}` : null)
    expect(headers.get('x-api-key')).toBe(subscription ? null : credential)
    expect(headers.get('x-gamut-connection')).toBeNull()
    if (subscription) betas.push('oauth-2025-04-20')
    expect(headers.get('anthropic-beta')).toBe(betas.join(','))
    expect(init?.body).toBeInstanceOf(ReadableStream)
    expect(await new Response(init?.body).text()).toBe(JSON.stringify(body))
  } finally { upstream.mockRestore() }
})

it('keeps subscription credentials in the app, including during prewarm', async () => {
  await handle.db.update(llmConnections).set({ provider: 'grok-subscription', config: JSON.stringify(connectionConfigSchema.parse({
    oauth: { accessToken: 'private-access', refreshToken: 'never-container-refresh', expiresAt: Date.now() + 3600000 },
  })) }).where(eq(llmConnections.id, state.currentId)).run()
  const response = await request('resolve', { sessionId: 'own-session', llmProviderId: state.currentId })
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.proxy).toBeUndefined()
  expect(JSON.stringify(body)).not.toContain('private-access')
  expect(await (await request('prewarm', {})).text()).not.toContain('private-access')
  expect(JSON.stringify(body)).not.toContain('never-container-refresh')
  expect(JSON.stringify(state.recordRuntime.mock.calls.at(-1))).not.toContain('private-access')
  expect((await request('resolve', { sessionId: 'own-session', llmProviderId: 'another-account', rejectedGeneration: 0 })).status).toBe(409)
})

it('returns a non-retryable reconnect contract for a revoked subscription', async () => {
  await handle.db.update(llmConnections).set({ provider: 'grok-subscription', config: JSON.stringify(connectionConfigSchema.parse({
    oauth: { accessToken: 'revoked', refreshToken: 'revoked-refresh', expiresAt: 0,
      refreshFailure: { reconnectRequired: true, retryAt: 0 } },
  })) }).where(eq(llmConnections.id, state.currentId)).run()
  const response = await request('resolve', { sessionId: 'own-session', llmProviderId: state.currentId, rejectedGeneration: 0 })
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ code: 'provider_reconnect_required', error: expect.stringContaining('reconnect in Settings') })
})

it.each(['chat-completions', 'responses'] as const)('rotates a saved static key through an existing %s proxy', async apiFormat => {
  const seen: Array<string | undefined> = []
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) { void chunk } // Drain before replying.
    seen.push(req.headers.authorization)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(apiFormat === 'responses'
      ? { id: 'r', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 1, output_tokens: 1 } }
      : { id: 'c', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`
  try {
    await saveConnection({ name: 'Account', provider: 'generic', config: {
      apiFormat, apiKeys: { genericApiKey: 'old-static-key', genericBaseUrl: baseUrl },
    } }, { userId: null, admin: true }, state.currentId)
    const first = await (await request('resolve', { sessionId: 'own-session' })).json()
    const client = new Anthropic({
      baseURL: 'http://app/runtime/s/own-session', apiKey: null, authToken: 'agent-test-token', maxRetries: 0,
      defaultHeaders: { 'x-gamut-connection': state.currentId },
      fetch: async (url, init) => app.request(url instanceof Request ? url : String(url), init),
    })
    const prompt = { model: 'model', max_tokens: 32, messages: [{ role: 'user' as const, content: 'Hi' }] }
    await client.messages.create(prompt)
    await saveConnection({ name: 'Account', provider: 'generic', config: { apiKeys: { genericApiKey: 'new-static-key' } } }, { userId: null, admin: true }, state.currentId)
    const next = await (await request('resolve', { sessionId: 'own-session' })).json()
    await client.messages.create(prompt)
    await client.messages.create(prompt)
    expect(seen).toEqual(['Bearer old-static-key', 'Bearer new-static-key', 'Bearer new-static-key'])
    expect(next.proxy).toBeUndefined()
    expect(next.generation).toBeGreaterThan(first.generation)
  } finally {
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
  }
})

it('does not serialize refreshed credentials', async () => {
  const selected = await resolveConnectionSelection({ llmProviderId: state.currentId, model: 'model' })
  if (!selected) throw new Error('Expected the fixture connection to resolve')
  const spy = vi.spyOn(selected.provider, 'getProxyConfig').mockResolvedValue({
    baseUrl: 'https://upstream.example/v1', format: 'responses', headers: {},
    credential: { accessToken: 'refreshed-access', expiresAt: Date.now() + 3600000, generation: selected.connection.generation + 1 },
  })
  try {
    const runtime = await connectionRuntime(selected, 'alpha')
    expect(JSON.stringify(runtime)).not.toContain('refreshed-access')
    expect(spy).toHaveBeenCalledOnce()
  } finally { spy.mockRestore() }
})

it('binds a new SDK session once before its metadata exists', async () => {
  const sessionId = crypto.randomUUID()
  const launch = await issueLaunch('alpha', state.currentId)
  const send = () => app.request(`/runtime/s/${sessionId}/v1/messages`, {
    method: 'POST', headers: { authorization: 'Bearer agent-test-token', 'x-gamut-connection': state.currentId },
    body: JSON.stringify({ model: 'model', messages: [{ role: 'user', content: 'Hello' }] }),
  })
  expect((await send()).status).toBe(404)
  expect((await request('bind', { launch, sessionId })).status).toBe(204)
  expect((await request('bind', { launch, sessionId })).status).toBe(404)
  const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
  try {
    expect((await send()).status).toBe(200)
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer static-key')
  } finally { upstream.mockRestore() }
})

it('streams a native request before the client finishes uploading it', async () => {
  const upload = new TransformStream<Uint8Array, Uint8Array>()
  const writer = upload.writable.getWriter()
  const encoder = new TextEncoder()
  const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = new Request(url, init).body!
    const reader = body.getReader()
    expect((await reader.read()).value).toEqual(encoder.encode('{ "model": "model",'))
    const rest = encoder.encode(' "messages": [] }')
    await writer.write(rest)
    await writer.close()
    expect((await reader.read()).value).toEqual(rest)
    expect((await reader.read()).done).toBe(true)
    return Response.json({ ok: true })
  })
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', headers: { authorization: 'Bearer agent-test-token', 'x-gamut-connection': state.currentId },
      body: upload.readable, duplex: 'half',
    }
    const response = app.request('/runtime/s/own-session/v1/messages', init)
    await writer.write(encoder.encode('{ "model": "model",'))
    expect((await response).status).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
  } finally { upstream.mockRestore() }
})

it('requires an active session and the current selection before forwarding', async () => {
  const upstream = vi.spyOn(globalThis, 'fetch')
  try {
    for (const [session, connection, status] of [
      ['removed-session', state.currentId, 404], ['own-session', 'different-connection', 409],
    ] as const) {
      const result = await app.request(`/runtime/s/${session}/v1/messages`, {
        method: 'POST', headers: { authorization: 'Bearer agent-test-token', 'x-gamut-connection': connection },
        body: JSON.stringify({ model: 'model', messages: [{ role: 'user', content: 'Hello' }] }),
      })
      expect(result.status).toBe(status)
    }
    expect(upstream).not.toHaveBeenCalled()
  } finally { upstream.mockRestore() }
})

it('forwards Prefer when the caller requests synchronous media generation', async () => {
  const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'succeeded' }))
  try {
    const response = await app.request('/runtime/platform/v1/replicate/predictions', {
      method: 'POST', headers: { authorization: 'Bearer agent-test-token', prefer: 'wait' }, body: '{}',
    })
    expect(response.status).toBe(200)
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get('prefer')).toBe('wait')
  } finally { upstream.mockRestore() }
})

it('attributes model calls to the agent name from the host', async () => {
  await handle.db.update(llmConnections).set({ provider: 'platform' }).where(eq(llmConnections.id, state.currentId)).run()
  const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
  try {
    const response = await app.request('/runtime/s/own-session/v1/messages', {
      method: 'POST', headers: { authorization: 'Bearer agent-test-token', 'x-gamut-connection': state.currentId },
      body: JSON.stringify({ model: 'model', messages: [{ role: 'user', content: 'Hello' }] }),
    })
    expect(response.status).toBe(200)
    const headers = new Headers(upstream.mock.calls[0][1]?.headers)
    expect(headers.get('x-superagent-agent-id')).toBe('alpha')
    expect(headers.get('x-superagent-agent-name')).toBe('Research%20Agent')
  } finally { upstream.mockRestore() }
})
