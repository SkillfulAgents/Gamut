import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_VERSION } from '../config/version'
import { PageUnreadableError } from './page-unreadable-error'
import { TinyFishWebProvider } from './tinyfish-web-provider'

const provider = new TinyFishWebProvider()
const keyed = { apiKeys: { tinyfishApiKey: 'tf-test' } }
const keyless = { apiKeys: {} }

function mockFetch(...replies: Array<[unknown, number?]>) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
    const [body, status = 200] = replies.length > 1 ? replies.shift()! : replies[0]
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function sent(fetchMock: ReturnType<typeof mockFetch>, call = 0) {
  const [url, init] = fetchMock.mock.calls[call]
  return { url: new URL(url), init: init!, headers: new Headers(init?.headers) }
}

function hits(...urls: string[]) {
  return { results: urls.map((url) => ({ url, title: url, snippet: 's' })) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('TinyFishWebProvider.search', () => {
  it('sends the query with the key and client headers and maps hits', async () => {
    const fetchMock = mockFetch([{ query: 'q', page: 0, total_results: 3, results: [
      { position: 1, site_name: 'example.com', url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', date: '2026-11-02' },
      { position: 2, url: 'https://example.com/b', title: null, snippet: null, date: '3 days ago' },
      { position: 3, url: 'javascript:alert(1)', title: 'Script', snippet: 'x' },
    ] }])
    expect(await provider.search('  q  ', { numResults: 5 }, keyed)).toEqual({ hits: [
      { url: 'https://example.com/a', title: 'A', snippet: 'Useful excerpt', publishedDate: '2026-11-02' },
      { url: 'https://example.com/b', title: null, snippet: '' },
    ] })
    const { url, init, headers } = sent(fetchMock)
    expect(url.origin).toBe('https://api.search.tinyfish.ai')
    expect(Object.fromEntries(url.searchParams)).toEqual({ query: 'q' })
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('manual')
    expect(headers.get('X-API-Key')).toBe('tf-test')
    expect(headers.get('X-TF-Client-Name')).toBe('gamut')
    expect(headers.get('User-Agent')).toBe(`Gamut/${APP_VERSION}`)
  })

  it('reads the key from TINYFISH_API_KEY and clamps to the requested count', async () => {
    vi.stubEnv('TINYFISH_API_KEY', ' tf-env ')
    const fetchMock = mockFetch([hits('https://a.test/1', 'https://a.test/2', 'https://a.test/3')])
    const res = await provider.search('q', { numResults: 2 }, keyless)
    expect(sent(fetchMock).headers.get('X-API-Key')).toBe('tf-env')
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://a.test/1', 'https://a.test/2'])
  })

  it('sends bare domains and date bounds, and keeps only requested hosts and their subdomains', async () => {
    const fetchMock = mockFetch([hits(
      'https://docs.python.org/3/', 'https://other.test/x', 'https://python.org/', 'https://mail.python.org/a',
    )])
    const res = await provider.search('q', {
      includeDomains: ['https://www.Python.org/'],
      excludeDomains: ['*.mail.python.org', 'Other.test'],
      startPublishedDate: '2026-01-01',
      endPublishedDate: '2026-06-30T12:00:00Z',
    }, keyed)
    expect(Object.fromEntries(sent(fetchMock).url.searchParams)).toEqual({
      query: 'q',
      include_domains: 'python.org',
      exclude_domains: 'other.test',
      after_date: '2026-01-01',
      before_date: '2026-06-30',
    })
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://docs.python.org/3/', 'https://python.org/', 'https://mail.python.org/a'])
    expect(res.warnings).toEqual(['Results outside the requested domains were removed.'])
  })

  it('matches a requested path here and keeps path exclusions local', async () => {
    const fetchMock = mockFetch([hits(
      'https://docs.python.org/3/library', 'https://docs.python.org/2/library', 'https://docs.python.org/3/whatsnew/x',
    )])
    const res = await provider.search('q', { includeDomains: ['docs.python.org/3/'], excludeDomains: ['docs.python.org/3/whatsnew'] }, keyed)
    expect(Object.fromEntries(sent(fetchMock).url.searchParams)).toEqual({ query: 'q', include_domains: 'docs.python.org' })
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://docs.python.org/3/library'])
  })

  it('returns nothing rather than search unfiltered when a requested domain is unusable', async () => {
    const fetchMock = mockFetch([hits('https://example.com/a')])
    for (const domain of ['münchen.de', 'localhost']) {
      const res = await provider.search('q', { includeDomains: ['python.org', domain] }, keyed)
      expect(res.hits).toEqual([])
      expect(res.warnings?.[0]).toContain('host names')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('filters on the host alone when the domain lists pass 1,000 characters', async () => {
    const domains = Array.from({ length: 80 }, (_, i) => `site-number-${i}.test`)
    const fetchMock = mockFetch([hits('https://site-number-3.test/a', 'https://elsewhere.test/b')])
    const res = await provider.search('q', { includeDomains: domains }, keyed)
    expect(Object.fromEntries(sent(fetchMock).url.searchParams)).toEqual({ query: 'q' })
    expect(res.hits.map((hit) => hit.url)).toEqual(['https://site-number-3.test/a'])
  })

  it('says when an excluded domain could not be used', async () => {
    const fetchMock = mockFetch([hits('https://example.com/a')])
    const res = await provider.search('q', { excludeDomains: ['pinterest', 'quora.com'] }, keyed)
    expect(sent(fetchMock).url.searchParams.get('exclude_domains')).toBe('quora.com')
    expect(res.warnings).toEqual(['Excluded domains that are not host names were ignored.'])
  })

  it('refuses empty or over-long queries and bad dates without a request', async () => {
    const fetchMock = mockFetch([hits()])
    await expect(provider.search('  ', {}, keyed)).rejects.toThrow('1–2,000 characters')
    await expect(provider.search('é'.repeat(2001), {}, keyed)).rejects.toThrow('1–2,000 characters')
    await expect(provider.search('q', { startPublishedDate: 'last week' }, keyed)).rejects.toThrow('date filter')
    expect(fetchMock).not.toHaveBeenCalled()
    mockFetch([hits()])
    await expect(provider.search('q', { startPublishedDate: '2026-06-01T10:00:00' }, keyed)).resolves.toEqual({ hits: [] })
    const fetchMock2 = mockFetch([hits()])
    await expect(provider.search('q', { startPublishedDate: '2026-02-01', endPublishedDate: '2026-01-01' }, keyed)).rejects.toThrow('date filter')
    expect(fetchMock2).not.toHaveBeenCalled()
  })

  it('asks for a key without a request when none is configured', async () => {
    vi.stubEnv('TINYFISH_API_KEY', '')
    const fetchMock = mockFetch([hits()])
    await expect(provider.search('q', {}, keyless)).rejects.toThrow('Add a TinyFish API key in Settings → Web Search')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['tf-SEC\nRETKEY', 'tf-SEC\rRETKEY', 'tf-SECRÉTKEY', 'tf SECRETKEY'])(
    'refuses a malformed key %j without a request or echoing it', async (key) => {
      const fetchMock = mockFetch([hits()])
      const err = await provider.search('q', {}, { apiKeys: { tinyfishApiKey: key } }).catch((e: Error) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('invalid characters')
      expect((err as Error).message).not.toContain('SEC')
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('does not retry a rejected key, names the code and says where to fix it', async () => {
    const fetchMock = mockFetch([{ error: { code: 'INVALID_API_KEY', message: 'tf-test is invalid' } }, 401])
    const err = await provider.search('q', {}, keyed).catch((e: Error) => e)
    expect((err as Error).message).toBe(
      'TinyFish request failed (HTTP 401, INVALID_API_KEY). Ask the user to check the TinyFish API key under Settings → Web Search.',
    )
    expect((err as Error).message).not.toContain('tf-test')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('explains an account with no credits', async () => {
    mockFetch([{ error: { code: 'INSUFFICIENT_CREDITS' } }, 402])
    await expect(provider.search('q', {}, keyed)).rejects.toThrow(/no credits left/)
  })

  it('retries a 5xx once', async () => {
    const fetchMock = mockFetch([{}, 503], [hits('https://a.test/1')])
    const res = await provider.search('q', {}, keyed)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(res.hits).toHaveLength(1)
  })

  it('does not follow a redirect', async () => {
    const fetchMock = mockFetch([{}, 302])
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('HTTP 302')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a body without a results list', async () => {
    mockFetch([{ detail: 'proxy page' }])
    await expect(provider.search('q', {}, keyed)).rejects.toThrow('invalid search results')
  })
})

describe('TinyFishWebProvider.fetch', () => {
  it('asks for Markdown under a per-URL budget and maps the page', async () => {
    const fetchMock = mockFetch([{ results: [{
      url: 'https://example.com/a', final_url: 'https://example.com/a/', title: 'A', published_date: '2026-05-01', text: '# Hello',
    }], errors: [] }])
    const res = await provider.fetch('https://example.com/a', {}, keyed)
    expect(res).toMatchObject({ url: 'https://example.com/a/', title: 'A', content: '# Hello', publishedDate: '2026-05-01' })
    expect(typeof res.fetchedAt).toBe('string')
    const { url, init, headers } = sent(fetchMock)
    expect(url.href).toBe('https://api.fetch.tinyfish.ai/')
    expect(init.method).toBe('POST')
    expect(headers.get('X-API-Key')).toBe('tf-test')
    expect(JSON.parse(String(init.body))).toEqual({ urls: ['https://example.com/a'], format: 'markdown', ttl: 3600, per_url_timeout_ms: 20000 })
  })

  it('cuts at the caller limit silently and at the host cap with a note', async () => {
    mockFetch([{ results: [{ url: 'https://example.com/a', text: 'x'.repeat(120_000) }], errors: [] }])
    expect((await provider.fetch('https://example.com/a', { maxChars: 10 }, keyed)).content).toBe('x'.repeat(10))
    const capped = (await provider.fetch('https://example.com/a', {}, keyed)).content
    expect(capped.length).toBeLessThanOrEqual(100_000)
    expect(capped).toMatch(/\[The page continues: this is the first 99,9\d\d of 120,000 characters\.\]$/)
  })

  it('reports a page TinyFish could not read as unreadable, not as a fault', async () => {
    mockFetch([{ results: [], errors: [{ url: 'https://example.com/a', error: 'page_not_found', status: 404 }] }])
    const err = await provider.fetch('https://example.com/a', {}, keyed).catch((e: Error) => e)
    expect(err).toBeInstanceOf(PageUnreadableError)
    expect((err as Error).message).toContain('page_not_found (HTTP 404)')
  })

  it('reports an empty page as unreadable', async () => {
    mockFetch([{ results: [{ url: 'https://example.com/a', text: '  ' }], errors: [] }])
    await expect(provider.fetch('https://example.com/a', {}, keyed)).rejects.toBeInstanceOf(PageUnreadableError)
  })
})

describe('TinyFishWebProvider.validateKey', () => {
  it('runs one search with the candidate key', async () => {
    const fetchMock = mockFetch([hits('https://a.test/1')])
    expect(await provider.validateKey(' tf-new ')).toEqual({ valid: true })
    expect(sent(fetchMock).headers.get('X-API-Key')).toBe('tf-new')
  })

  it('reports a rejected key as invalid', async () => {
    mockFetch([{ error: { code: 'INVALID_API_KEY' } }, 401])
    expect(await provider.validateKey('tf-bad')).toEqual({ valid: false, error: 'Invalid API key' })
  })

  it('reports a refusal as TinyFish said it, not as a bad key', async () => {
    mockFetch([{ error: { code: 'FORBIDDEN' } }, 403])
    expect(await provider.validateKey('tf-ok')).toEqual({
      valid: false, error: 'TinyFish request failed (HTTP 403, FORBIDDEN). TinyFish refused the request.',
    })
  })
})
