// @libsql-must-pass
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

vi.mock('@shared/lib/proxy/token-store', () => ({ validateProxyToken: vi.fn(async () => 'test-agent') }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ getPlatformAccessToken: async () => null }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { getActiveWebProvider, resolveEffectiveWebVendor } from '@shared/lib/web-provider'
import webFetch from './web-fetch'
import webSearch from './web-search'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const KEY = 'tf-integration-key'

beforeEach(async () => {
  for (const name of ['TINYFISH_API_KEY', 'PLATFORM_TOKEN', 'EXA_API_KEY']) vi.stubEnv(name, '')
  handle = await createTestDatabase()
  testDb = handle.db
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await handle.close()
})

const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer isolated-test-token' }
const app = () => new Hono()
  .route('/api/x-agent/web-search', webSearch)
  .route('/api/x-agent/web-fetch', webFetch)

function post(path: 'web-search/search' | 'web-fetch/fetch', body: unknown) {
  return app().request(`http://localhost/api/x-agent/${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
}

it('serves a saved TinyFish choice for search and fetch through the host routes with the operator policy applied', async () => {
  await mutateSettings((s) => {
    s.webProvider = 'tinyfish'
    s.apiKeys = { tinyfishApiKey: KEY }
    s.webBlockedSites = ['blocked.test']
  })
  expect(await resolveEffectiveWebVendor()).toBe('tinyfish')
  expect((await getActiveWebProvider())?.fetch).toBeTypeOf('function')

  const urls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    urls.push(new URL(url).origin)
    expect(new Headers(init.headers).get('X-API-Key')).toBe(KEY)
    const payload = url.startsWith('https://api.search.tinyfish.ai')
      ? { query: 'q', page: 0, results: [
        { position: 1, url: 'https://example.com/guide', title: 'Guide', snippet: 'Search works through the host.' },
        { position: 2, url: 'https://blocked.test/page', title: 'Blocked', snippet: 'Must not reach the agent' },
      ] }
      : { results: [{ url: 'https://example.com/guide', title: 'Guide', text: 'Full page text' }], errors: [] }
    return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } })
  }))

  const searchRes = await post('web-search/search', { query: 'search', numResults: 2 })
  expect(searchRes.status).toBe(200)
  const searchBody = await searchRes.json() as { hits: Array<{ url: string }>, warnings?: string[] }
  expect(searchBody.hits.map((hit) => hit.url)).toEqual(['https://example.com/guide'])
  expect(searchBody.warnings).toEqual(['1 result removed by your allowed-sites policy'])

  const fetchRes = await post('web-fetch/fetch', { url: 'https://example.com/guide' })
  expect(fetchRes.status).toBe(200)
  expect(await fetchRes.json()).toMatchObject({ result: { url: 'https://example.com/guide', content: 'Full page text' } })
  expect(urls).toEqual(['https://api.search.tinyfish.ai', 'https://api.fetch.tinyfish.ai'])
})

it('keeps the key out of what the agent sees when TinyFish rejects it', async () => {
  await mutateSettings((s) => {
    s.webProvider = 'tinyfish'
    s.apiKeys = { tinyfishApiKey: KEY }
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ error: { code: 'INVALID_API_KEY', message: `bad key ${KEY}` } }),
    { status: 401, headers: { 'Content-Type': 'application/json' } },
  )))
  const res = await post('web-search/search', { query: 'search' })
  const text = await res.text()
  expect(res.status).toBeGreaterThanOrEqual(400)
  expect(text).toContain('INVALID_API_KEY')
  expect(text).not.toContain(KEY)
})
