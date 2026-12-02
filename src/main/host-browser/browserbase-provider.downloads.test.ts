/**
 * The Browserbase and platform providers' downloads: each read checks the
 * session the container names against the agent's context mapping (the
 * database's, so any process answers), then goes to Browserbase's Downloads
 * API, directly or through the platform's proxy. Against a fake Browserbase
 * that answers as the real one did (2026-11-27).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ mappings: new Map<string, string>() }))
vi.mock('@shared/lib/config/settings', () => ({
  getSettings: async () => ({ apiKeys: {}, app: {} }),
  getEffectiveBrowserbaseApiKey: async () => 'bb-test',
  effectiveBrowserbaseApiKeyFrom: () => 'bb-test',
  effectiveBrowserbaseProjectIdFrom: () => 'proj',
}))
vi.mock('@shared/lib/services/platform-auth-service', () => ({
  getPlatformAccessToken: async () => 'platform-token',
  platformAccessTokenFrom: () => 'platform-token',
}))
vi.mock('@shared/lib/platform-auth/config', () => ({ getPlatformProxyBaseUrl: () => 'https://proxy.example' }))
vi.mock('./context-map-store', () => ({
  readContextMapping: async (provider: string, key: string) => h.mappings.get(`${provider}:${key}`) ?? null,
  getOrCreateMapping: async () => 'unused',
}))
vi.mock('./google-passkey-recovery', () => ({ GooglePasskeyRecovery: class { watch() {} stop() {} } }))

import { BrowserbaseProvider } from './browserbase-provider'
import { PlatformBrowserProvider } from './platform-provider'
import { DownloadTooLargeError, DownloadsUnsupportedError, MAX_BROWSER_DOWNLOAD_BYTES, SessionNotOwnedError } from './downloads'

afterEach(() => vi.unstubAllGlobals())

describe.each([
  {
    name: 'Browserbase', create: () => new BrowserbaseProvider(), base: 'https://api.browserbase.com/v1',
    authHeader: 'X-BB-API-Key', token: 'bb-test', contextId: 'personal', missingListing: /Browserbase answered 404/,
  },
  {
    name: 'Platform', create: () => new PlatformBrowserProvider(), base: 'https://proxy.example/v1/browserbase',
    authHeader: 'Authorization', token: 'Bearer platform-token', contextId: 'managed', missingListing: DownloadsUnsupportedError,
  },
])('$name downloads', ({ create, base, authHeader, token, contextId, missingListing }) => {
  let provider: ReturnType<typeof create>
  let files: Array<{ id: string; sessionId: string; filename: string; size: number; content: string }>
  let requests: string[]
  let listingAvailable: boolean
  let ignoreSessionFilter: boolean

  function store(filename: string, content: string, sessionId = 'sess-a', size = Buffer.byteLength(content)) {
    files.push({ id: `dl-${files.length + 1}`, filename, sessionId, size, content })
  }

  beforeEach(() => {
    provider = create()
    h.mappings = new Map([['browserbase:agent-a', 'personal'], ['platform:agent-a', 'managed']])
    files = []
    requests = []
    listingAvailable = true
    ignoreSessionFilter = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      if (!url.startsWith(base + '/') || headers.get(authHeader) !== token) throw new Error('Unexpected Browserbase endpoint or credentials')
      const path = url.slice(base.length).split('?')[0]
      requests.push(url.slice(base.length))
      if (path === '/sessions/sess-a') return Response.json({ id: 'sess-a', status: 'COMPLETED', contextId })
      if (path === '/sessions/sess-b') return Response.json({ id: 'sess-b', status: 'RUNNING', contextId: 'another-context' })
      if (path === '/sessions/no-context') return Response.json({ id: 'no-context', status: 'RUNNING', contextId: null })
      if (path === '/downloads' && listingAvailable) {
        const { searchParams } = new URL(url)
        const offset = Number(searchParams.get('offset'))
        const limit = Number(searchParams.get('limit'))
        const listed = files.filter((file) => ignoreSessionFilter || file.sessionId === searchParams.get('sessionId'))
        const downloads = listed.slice(offset, offset + limit).map(({ id, sessionId, filename, size }) => ({ id, sessionId, filename, size }))
        return Response.json({ downloads, total: listed.length })
      }
      const file = files.find(({ id }) => path === '/downloads/' + id)
      if (file && headers.get('accept') === 'application/octet-stream') return new Response(file.content)
      return Response.json({ error: 'not found' }, { status: 404 })
    }))
  })

  it("lists and reads a completed session by guid using the agent's stored context", async () => {
    store('guid-1', 'keyword,volume\n')
    store('guid-1', 'another session', 'sess-b')
    expect(await provider.listDownloads('agent-a', 'sess-a')).toEqual([{ name: 'guid-1', size: 15 }])
    const stream = await provider.readDownload('agent-a', 'sess-a', { guid: 'guid-1' })
    expect(await new Response(stream).text()).toBe('keyword,volume\n')
    expect(requests).toEqual([
      '/sessions/sess-a', '/downloads?sessionId=sess-a&limit=100&offset=0',
      '/sessions/sess-a', '/downloads?sessionId=sess-a&limit=100&offset=0', '/downloads/dl-1',
    ])
    expect(await provider.readDownload('agent-a', 'sess-a', { guid: 'guid-2' })).toBeNull()
  })

  it('checks ownership before listing or reading any files', async () => {
    await expect(provider.readDownload('agent-a', 'sess-b', { guid: 'guid-1' })).rejects.toBeInstanceOf(SessionNotOwnedError)
    await expect(provider.listDownloads('agent-b', 'sess-a')).rejects.toBeInstanceOf(SessionNotOwnedError)
    await expect(provider.listDownloads('agent-a', 'unknown')).rejects.toBeInstanceOf(SessionNotOwnedError)
    await expect(provider.listDownloads('agent-a', 'no-context')).rejects.toBeInstanceOf(SessionNotOwnedError)
    expect(requests.some((url) => url.startsWith('/downloads'))).toBe(false)
  })

  it('checks the current context again when reading a file it listed earlier', async () => {
    store('guid-1', 'file')
    expect(await provider.listDownloads('agent-a', 'sess-a')).toHaveLength(1)
    h.mappings.set(`${provider.id}:agent-a`, 'replacement-context')
    requests.length = 0
    await expect(provider.readDownload('agent-a', 'sess-a', { guid: 'guid-1' })).rejects.toBeInstanceOf(SessionNotOwnedError)
    expect(requests).toEqual(['/sessions/sess-a'])
  })

  it('filters out files from other sessions when the API returns a project-wide listing', async () => {
    ignoreSessionFilter = true
    store('guid-1', 'mine')
    store('guid-2', 'other', 'sess-b')
    expect(await provider.listDownloads('agent-a', 'sess-a')).toEqual([{ name: 'guid-1', size: 4 }])
    expect(await provider.readDownload('agent-a', 'sess-a', { guid: 'guid-2' })).toBeNull()
  })

  it('finds a download past the first page', async () => {
    for (let i = 0; i < 100; i++) store(`guid-${i}`, 'x')
    store('guid-last', 'last')
    const stream = await provider.readDownload('agent-a', 'sess-a', { guid: 'guid-last' })
    expect(await new Response(stream).text()).toBe('last')
  })

  it('rejects an oversized file before requesting its bytes', async () => {
    store('guid-big', '', 'sess-a', MAX_BROWSER_DOWNLOAD_BYTES + 1)
    await expect(provider.readDownload('agent-a', 'sess-a', { guid: 'guid-big' })).rejects.toBeInstanceOf(DownloadTooLargeError)
    expect(requests).toEqual(['/sessions/sess-a', '/downloads?sessionId=sess-a&limit=100&offset=0'])
  })

  it('reports an unavailable listing endpoint', async () => {
    listingAvailable = false
    await expect(provider.listDownloads('agent-a', 'sess-a')).rejects.toThrow(missingListing)
    await expect(provider.readDownload('agent-a', 'sess-a', { guid: 'guid-1' })).rejects.toThrow(missingListing)
  })
})
