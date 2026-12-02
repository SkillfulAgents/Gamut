import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '../config/version'
import { KeenableWebProvider } from './keenable-web-provider'

const provider = new KeenableWebProvider()
const keyless = { apiKeys: {} }
const keyed = { apiKeys: { keenableApiKey: 'kn-test' } }

function mockFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function sent(fetchMock: ReturnType<typeof mockFetch>, call = 0) {
  const [url, init] = fetchMock.mock.calls[call]
  return { url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('KeenableWebProvider.search', () => {
  it('searches keyless through the public endpoint with an app title and maps hits', async () => {
    vi.stubEnv('KEENABLE_API_KEY', '')
    const fetchMock = mockFetch({ query: 'q', mode: 'pro', results: [
      { url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', description: '', published_at: '2026-11-02T00:00:00Z' },
      { url: 'https://example.com/b', title: null, snippet: '', description: 'Fallback description', published_at: null },
    ] })
    expect(await provider.search('q', { numResults: 2 }, keyless)).toEqual({ hits: [
      { url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', publishedDate: '2026-11-02T00:00:00Z' },
      { url: 'https://example.com/b', title: null, snippet: 'Fallback description' },
    ] })
    const { url, headers, body } = sent(fetchMock)
    expect(url).toBe('https://api.keenable.ai/v1/search/public')
    expect(headers.get('X-Keenable-Title')).toBe('Gamut')
    expect(headers.has('X-API-Key')).toBe(false)
    expect(headers.get('User-Agent')).toBe(`Gamut/${APP_VERSION}`)
    expect(body).toEqual({ query: 'q', max_results: 2, snippet_max_length: 800, disable_cards: true })
  })

  it('uses the key endpoint and header when a key is saved', async () => {
    const fetchMock = mockFetch({ results: [] })
    await provider.search('q', {}, keyed)
    const { url, headers, body } = sent(fetchMock)
    expect(url).toBe('https://api.keenable.ai/v1/search')
    expect(headers.get('X-API-Key')).toBe('kn-test')
    expect(headers.has('X-Keenable-Title')).toBe(false)
    expect(body.max_results).toBe(10)
  })

  it('reads the key from KEENABLE_API_KEY when settings have none', async () => {
    vi.stubEnv('KEENABLE_API_KEY', 'kn-env')
    const fetchMock = mockFetch({ results: [] })
    await provider.search('q', {}, keyless)
    expect(sent(fetchMock).headers.get('X-API-Key')).toBe('kn-env')
  })

  it('sends one requested domain as site, plus exclusions and date bounds', async () => {
    const fetchMock = mockFetch({ results: [] })
    await provider.search('q', {
      numResults: 100,
      includeDomains: ['*.python.org'],
      excludeDomains: ['wiki.python.org', '*.mail.python.org'],
      startPublishedDate: '2026-01-01',
      endPublishedDate: '2026-06-30T00:00:00Z',
    }, keyed)
    expect(sent(fetchMock).body).toEqual({
      query: 'q',
      max_results: 25,
      snippet_max_length: 800,
      disable_cards: true,
      site: 'python.org',
      exclude_domains: ['wiki.python.org'],
      published_after: '2026-01-01',
      published_before: '2026-06-30T00:00:00Z',
    })
  })

  it('searches unrestricted for several domains and keeps only those hosts and subdomains', async () => {
    const fetchMock = mockFetch({ results: [
      { url: 'https://docs.python.org/3/', title: 'Docs', snippet: 'a' },
      { url: 'https://other.test/x', title: 'Other', snippet: 'b' },
      { url: 'https://nodejs.org/en', title: 'Node', snippet: 'c' },
      { url: 'https://x.mail.python.org/', title: 'Mail', snippet: 'd' },
    ] })
    const res = await provider.search('q', {
      includeDomains: ['python.org', 'nodejs.org'],
      excludeDomains: ['*.mail.python.org'],
    }, keyed)
    expect(sent(fetchMock).body.site).toBeUndefined()
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://docs.python.org/3/', 'https://nodejs.org/en'])
    expect(res.warnings).toEqual(['Results outside the requested domains were removed.'])
  })

  it('does not retry a rejected key', async () => {
    const fetchMock = mockFetch({ error: 'Unauthorized' }, 401)
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('Keenable request failed: 401')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed body instead of reporting no results', async () => {
    mockFetch({})
    await expect(provider.search('q', {}, keyed)).rejects.toThrow()
  })
})

describe('KeenableWebProvider.fetch', () => {
  it('fetches one page with a content cap and maps it', async () => {
    const fetchMock = mockFetch({ results: [
      { url: 'https://example.com/', title: 'Example Domain', content: 'Body text', description: '', favicon: 'https://example.com/favicon.ico', truncated: false, total_chars: 9 },
    ] })
    const res = await provider.fetch('https://example.com', { maxChars: 500 }, keyless)
    expect(res).toMatchObject({ url: 'https://example.com/', title: 'Example Domain', content: 'Body text', favicon: 'https://example.com/favicon.ico' })
    expect(Number.isFinite(Date.parse(res.fetchedAt))).toBe(true)
    const { url, body } = sent(fetchMock)
    expect(url).toBe('https://api.keenable.ai/v1/fetch/public')
    expect(body).toEqual({ urls: ['https://example.com'], content: { max_chars: 500 } })
  })

  it('omits the content cap when none is requested', async () => {
    const fetchMock = mockFetch({ results: [{ url: 'https://example.com/', title: 'E', content: 'x' }] })
    await provider.fetch('https://example.com', {}, keyed)
    expect(sent(fetchMock).url).toBe('https://api.keenable.ai/v1/fetch')
    expect(sent(fetchMock).body).toEqual({ urls: ['https://example.com'] })
  })

  it('surfaces a per-URL error from Keenable', async () => {
    mockFetch({ results: [{ url: 'https://down.test/', error: { status: 502, code: 'target_unreachable', message: 'The target page could not be reached.' } }] })
    await expect(provider.fetch('https://down.test/', {}, keyed)).rejects.toThrow(/could not read the page: The target page could not be reached/)
  })
})

describe('KeenableWebProvider.validateKey', () => {
  it('accepts a working key and rejects a 401', async () => {
    const fetchMock = mockFetch({ results: [] })
    expect(await provider.validateKey('kn-good')).toEqual({ valid: true })
    expect(sent(fetchMock).headers.get('X-API-Key')).toBe('kn-good')
    mockFetch({ error: 'Unauthorized' }, 401)
    expect(await provider.validateKey('kn-bad')).toEqual({ valid: false, error: 'Invalid API key' })
    expect(await provider.validateKey('  ')).toEqual({ valid: false, error: 'API key is required' })
  })
})
