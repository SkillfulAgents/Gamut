// @libsql-must-pass
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { gzipSync } from 'node:zlib'
import { inspect } from 'node:util'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({ validateProxyToken: vi.fn(async () => 'test-agent') }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ getPlatformAccessToken: async () => null, platformAccessTokenFrom: () => null }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { captureException } from '@shared/lib/error-reporting'
import { getSettings, mutateSettings } from '@shared/lib/config/settings'
import { apiKeySettingsPatchSchema } from '@shared/lib/config/settings-patch'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { activeWebFetchProviderFrom, findWebProvider, resolveEffectiveWebVendor } from '@shared/lib/web-provider'
import webSearch from './web-search'

const KEY = "fixture-'\\-key"
const API = 'https://api.context.dev/v1/web/search'
const nativeFetch = globalThis.fetch
const hit = { url: 'https://example.org/guide', title: 'Guide', description: 'Basic excerpt', highlights: { code: 'SUCCESS', highlights: ['Relevant passage'] } }
let fixture: Server
let fixtureUrl: string
let mode: string
let calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }>
let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

beforeAll(async () => {
  fixture = createServer((req, res) => {
    req.resume()
    if (mode.startsWith('status403-cancel')) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.write('{'); return }
    if (mode === 'stalled-body') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); return }
    if (mode === 'redirect') { res.writeHead(302, { Location: 'http://127.0.0.1:1/forbidden' }); res.end(); return }
    if (mode.startsWith('status')) { res.writeHead(Number(mode.slice(6))); res.end(JSON.stringify({ message: KEY })); return }
    let payload: unknown = { results: [hit], partial: false }
    if (mode === 'empty') payload = { results: [] }
    if (mode === 'many') payload = { results: Array.from({ length: 30 }, (_, i) => ({ ...hit, url: `https://example.org/${i}` })) }
    if (mode === 'policy') payload = { results: [hit, { ...hit, url: 'https://blocked.test/page' }] }
    if (mode === 'domains') payload = { results: [hit, { ...hit, url: 'https://docs.example.org/guide' }, { ...hit, url: 'https://other.test/guide' }, { ...hit, url: 'https://example.org.evil.test/guide' }] }
    if (mode === 'highlight-failure') payload = { results: [{ ...hit, highlights: { code: 'TIMEOUT', highlights: null } }] }
    if (mode === 'highlight-omitted-payload') payload = { results: [{ ...hit, highlights: { code: 'TIMEOUT' } }] }
    if (mode === 'highlight-whitespace') payload = { results: [{ ...hit, highlights: { code: 'SUCCESS', highlights: ['  ', '\n\t'] } }] }
    if (mode === 'missing-highlights') payload = { results: [{ url: hit.url, title: hit.title, description: hit.description }] }
    if (mode === 'unsafe') payload = { results: [{ ...hit, url: `https://user:${encodeURIComponent(KEY)}@example.org` }] }
    if (mode === 'non-http') payload = { results: [{ ...hit, url: 'file:///etc/passwd' }] }
    if (mode === 'partial') payload = { results: [hit], partial: true }
    if (mode === 'partial-null') payload = { results: [hit], partial: null }
    if (mode === 'partial-zero') payload = { results: [hit], partial: 0 }
    if (mode === 'partial-string') payload = { results: [hit], partial: 'false' }
    if (mode === 'malformed') payload = { results: [{ url: KEY, title: 3 }] }
    if (mode === 'envelope') payload = { results: [], error_code: 'INPUT_VALIDATION_ERROR', message: KEY }
    if (mode === 'missing') payload = {}
    let body = mode === 'invalid-json' ? `{${KEY}` : JSON.stringify(payload)
    if (['large', 'chunked', 'gzip'].includes(mode)) body = JSON.stringify({ results: [{ ...hit, description: 'a'.repeat(2 * 1024 * 1024) }] })
    res.setHeader('Content-Type', 'application/json')
    if (mode === 'gzip') { const compressed = gzipSync(body); res.setHeader('Content-Encoding', 'gzip'); res.end(compressed); return }
    if (mode === 'chunked') { res.write(body.slice(0, 20)); res.end(body.slice(20)); return }
    res.end(body)
  })
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve))
  const address = fixture.address()
  if (!address || typeof address === 'string') throw new Error('Fixture failed to bind')
  fixtureUrl = `http://127.0.0.1:${address.port}`
})
afterAll(async () => { fixture.closeAllConnections(); await new Promise<void>((resolve) => fixture.close(() => resolve())) })
beforeEach(async () => {
  vi.clearAllMocks()
  for (const name of ['CONTEXT_DEV_API_KEY', 'YDC_API_KEY', 'PARALLEL_API_KEY', 'PLATFORM_TOKEN', 'EXA_API_KEY']) vi.stubEnv(name, '')
  handle = await createTestDatabase()
  testDb = handle.db
  mode = 'valid'
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(API)
    calls.push({ url, init, body: JSON.parse(String(init.body)) })
    if (mode === 'transport') throw new Error(`raw ${KEY} escaped ${JSON.stringify(KEY)}`, { cause: new Error(KEY) })
    if (mode === 'timeout') throw new DOMException(KEY, 'TimeoutError')
    const response = await nativeFetch(fixtureUrl, init)
    if (mode === 'status403-cancel-pending') return response.clone()
    if (mode === 'status403-cancel-rejected') response.body!.cancel = async () => { throw new Error(KEY, { cause: new Error(KEY) }) }
    return response
  }))
  await mutateSettings((s) => { s.webProvider = 'context'; s.apiKeys = { contextApiKey: KEY } })
})
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await handle.close() })

const app = new Hono().route('/api/x-agent/web-search', webSearch)
const request = (body: Record<string, unknown> = { query: 'search fixture', numResults: 1 }) => app.request('http://localhost/api/x-agent/web-search/search', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-test-token' }, body: JSON.stringify(body),
})

it('routes a saved Context choice through the native factory, HTTP transport and operator policy without changing page reading', async () => {
  await mutateSettings((s) => { s.webBlockedSites = ['blocked.test'] })
  mode = 'policy'
  expect(await resolveEffectiveWebVendor()).toBe('context')
  expect(activeWebFetchProviderFrom(await getSettings())).toBeNull()
  const response = await request({ query: 'search fixture', numResults: 2 })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ hits: [{ url: hit.url, title: hit.title, snippet: 'Relevant passage' }], warnings: ['1 result removed by your allowed-sites policy'] })
  expect(calls).toHaveLength(1)
  expect(calls[0].body).toMatchObject({ query: 'search fixture', numResults: 10, highlightsOptions: { enabled: true } })
  expect(new Headers(calls[0].init.headers).get('Authorization')).toBe(`Bearer ${KEY}`)
  expect(calls[0].init.redirect).toBe('manual')
})

it('persists the strict key field, prefers settings over environment and never silently selects Context', async () => {
  expect(apiKeySettingsPatchSchema.parse({ contextApiKey: KEY })).toEqual({ contextApiKey: KEY })
  const provider = findWebProvider('context')
  expect(provider).not.toBeNull()
  vi.stubEnv('CONTEXT_DEV_API_KEY', 'environment-fixture')
  expect(provider!.effectiveApiKeyFrom(await getSettings())).toBe(KEY)
  expect(provider!.apiKeyStatusFrom(await getSettings())).toEqual({ isConfigured: true, source: 'settings' })
  await mutateSettings((s) => { s.apiKeys = {}; delete s.webProvider })
  expect(await resolveEffectiveWebVendor()).toBe('native')
  expect(provider!.effectiveApiKeyFrom(await getSettings())).toBe('environment-fixture')
})

it.each([1, 5, 25, 100])('bounds the API count and locally returns the requested host count %i', async (count) => {
  mode = 'many'
  const response = await request({ query: 'count fixture', numResults: count })
  expect(response.status).toBe(200)
  expect((await response.json()).hits).toHaveLength(Math.min(count, 25))
  expect(calls[0].body.numResults).toBe(Math.max(10, Math.min(count, 25)))
})

it('keeps empty search distinct from a failed response', async () => { mode = 'empty'; const response = await request(); expect(response.status).toBe(200); expect(await response.json()).toEqual({ hits: [] }) })

it.each(['partial', 'partial-null', 'partial-zero', 'partial-string', 'malformed', 'missing', 'envelope', 'invalid-json', 'unsafe', 'non-http', 'large', 'chunked', 'gzip', 'redirect'])('rejects %s safely through the error-reporting boundary', async (scenario) => {
  mode = scenario
  const response = await request()
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(1)
  const visible = JSON.stringify(await response.json()) + inspect(vi.mocked(captureException).mock.calls, { depth: 10 })
  expect(visible).not.toContain(KEY)
  expect(visible).not.toContain(JSON.stringify(KEY).slice(1, -1))
  expect(visible).not.toContain('ZodError')
})

it.each(['highlight-failure', 'missing-highlights', 'highlight-omitted-payload', 'highlight-whitespace'])('labels %s instead of presenting basic descriptions as Highlights', async (scenario) => {
  mode = scenario
  const response = await request()
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.hits[0].snippet).toBe('Basic excerpt')
  expect(body.warnings.join(' ')).toMatch(/highlight/i)
})

it.each([401, 403, 429, 500])('reports HTTP%i without reflecting a provider error body', async (status) => {
  mode = `status${status}`
  const response = await request()
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(status >= 429 ? 2 : 1)
  const visible = JSON.stringify(await response.json()) + inspect(vi.mocked(captureException).mock.calls, { depth: 10 })
  expect(visible).toContain(String(status))
  expect(visible).not.toContain(KEY)
})

it.each(['transport', 'timeout'])('sanitizes %s errors and cause chains before tracing or key validation', async (scenario) => {
  mode = scenario
  const response = await request()
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(scenario === 'timeout' ? 1 : 2)
  const provider = findWebProvider('context')
  expect(provider).not.toBeNull()
  const result = await provider!.validateKey(KEY)
  expect(result.valid).toBe(false)
  const visible = JSON.stringify(result) + JSON.stringify(await response.json()) + inspect(vi.mocked(captureException).mock.calls, { depth: 10 })
  expect(visible).not.toContain(KEY)
  expect(visible).not.toContain(JSON.stringify(KEY).slice(1, -1))
})

it('fails a pinned missing key instead of using anonymous search', async () => {
  await mutateSettings((s) => { s.apiKeys = {} })
  const response = await request()
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(0)
  expect((await response.json()).error).toMatch(/API key/i)
})

it('rejects overlong queries, exact dates and path filters without billing an unsupported request', async () => {
  for (const body of [{ query: '𐐷'.repeat(501) }, { query: 'test', startPublishedDate: '2026-01-01' }, { query: 'test', includeDomains: ['example.org/path'] }]) {
    expect((await request(body)).status).toBe(502)
  }
  expect(calls).toHaveLength(0)
})

it('forwards only bare domains and enforces include/exclude intent locally', async () => {
  mode = 'domains'
  const response = await request({ query: 'domain fixture', includeDomains: ['example.org'], excludeDomains: ['other.test'], numResults: 5 })
  expect(response.status).toBe(200)
  expect((await response.json()).hits.map((x: { url: string }) => x.url)).toEqual(['https://example.org/guide', 'https://docs.example.org/guide'])
  expect(calls[0].body.includeDomains).toEqual(['example.org'])
  expect(calls[0].body.excludeDomains).toBeUndefined()
})

it('model domain exclusions cover the host and subdomains, not suffix-spoof hosts', async () => {
  mode = 'domains'
  const response = await request({ query: 'domain fixture', excludeDomains: ['example.org'], numResults: 5 })
  expect(response.status).toBe(200)
  expect((await response.json()).hits.map((x: { url: string }) => x.url)).toEqual(['https://other.test/guide', 'https://example.org.evil.test/guide'])
  expect(calls[0].body.excludeDomains).toBeUndefined()
})

it('operator bare-host policy stays exact and distinct from model domain intent', async () => {
  mode = 'domains'
  await mutateSettings((s) => { s.webBlockedSites = ['example.org'] })
  const response = await request({ query: 'operator policy fixture', numResults: 5 })
  expect(response.status).toBe(200)
  expect((await response.json()).hits.map((x: { url: string }) => x.url)).toEqual(['https://docs.example.org/guide', 'https://other.test/guide', 'https://example.org.evil.test/guide'])
})

it.each(['*.example.org', 'https://example.org', 'example.org/path'])('rejects unsupported domain form %s without widening it', async (domain) => {
  const response = await request({ query: 'domain fixture', excludeDomains: [domain] })
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(0)
})

it('cancels a stalled HTTP response body at the shared deadline without another billed POST', async () => {
  mode = 'stalled-body'
  const response = await request()
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(1)
  expect(JSON.stringify(await response.json())).not.toContain(KEY)
}, 35_000)

it.each(['status403-cancel-pending', 'status403-cancel-rejected'])('preserves HTTP403 with %s instead of hanging or retrying a billed request', async (scenario) => {
  mode = scenario
  const response = await request()
  expect(response.status).toBe(502)
  expect(calls).toHaveLength(1)
  const visible = JSON.stringify(await response.json()) + inspect(vi.mocked(captureException).mock.calls, { depth: 10 })
  expect(visible).toContain('403')
  expect(visible).not.toContain(KEY)
}, 5_000)
