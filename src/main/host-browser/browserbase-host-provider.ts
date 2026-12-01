import { browserbaseDownloadListSchema, browserbaseSessionSchema, type BrowserbaseDownload } from './browserbase-schemas'
import { CloudBrowserProvider } from './cloud-browser-provider'
import { readContextMapping } from './context-map-store'
import {
  DownloadTooLargeError,
  DownloadsUnsupportedError,
  MAX_BROWSER_DOWNLOAD_BYTES,
  SessionNotOwnedError,
  assertSessionOwned,
  findStoredDownload,
  streamBrowserDownload,
} from './downloads'
import type { BrowserDownloadRef, StoredDownload } from './types'

const PAGE_SIZE = 100
const MAX_PAGES = 10
const REQUEST_TIMEOUT_MS = 60_000

interface DownloadsApi {
  base: string
  headers: Record<string, string>
  /** The platform proxy returns 404 when its downloads endpoint is unavailable. */
  unsupportedOn404?: string
}

async function failed(response: Response, what: string): Promise<Error> {
  return new Error(`Browserbase answered ${response.status} ${what}: ${(await response.text()).slice(0, 300)}`)
}

/** Browserbase sessions can be accessed directly or through the platform proxy. */
export abstract class BrowserbaseHostProvider extends CloudBrowserProvider {
  abstract override readonly id: 'browserbase' | 'platform'
  protected abstract downloadsApi(): Promise<DownloadsApi>

  override async listDownloads(agentId: string, sessionId: string): Promise<StoredDownload[]> {
    const { files } = await this.sessionDownloads(agentId, sessionId)
    return files.map((file) => ({ name: file.filename, size: file.size ?? null }))
  }

  override async readDownload(agentId: string, sessionId: string, download: BrowserDownloadRef): Promise<ReadableStream<Uint8Array> | null> {
    const { api, files } = await this.sessionDownloads(agentId, sessionId)
    const stored = findStoredDownload(files, (file) => file.filename, download)
    if (!stored) return null
    if (stored.size != null && stored.size > MAX_BROWSER_DOWNLOAD_BYTES) throw new DownloadTooLargeError(stored.size)

    const response = await fetch(`${api.base}/downloads/${encodeURIComponent(stored.id)}`, {
      headers: { ...api.headers, Accept: 'application/octet-stream' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) throw await failed(response, `reading download ${stored.id}`)
    return streamBrowserDownload(response)
  }

  private async sessionDownloads(agentId: string, sessionId: string) {
    const api = await this.downloadsApi()
    const contextId = await readContextMapping(this.id, agentId)
    // Browserbase keeps the context and downloads of a session after it ends.
    const session = await fetch(`${api.base}/sessions/${encodeURIComponent(sessionId)}`, {
      headers: api.headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (session.status === 404) throw new SessionNotOwnedError()
    if (!session.ok) throw await failed(session, 'reading the session')
    assertSessionOwned(browserbaseSessionSchema.parse(await session.json()).contextId, contextId)

    const files: BrowserbaseDownload[] = []
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ sessionId, limit: String(PAGE_SIZE), offset: String(page * PAGE_SIZE) })
      const response = await fetch(`${api.base}/downloads?${query}`, {
        headers: api.headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.status === 404 && api.unsupportedOn404) throw new DownloadsUnsupportedError(api.unsupportedOn404)
      if (!response.ok) throw await failed(response, "listing the session's downloads")
      const { downloads } = browserbaseDownloadListSchema.parse(await response.json())
      // The project is shared, so check the session on each returned file too.
      files.push(...downloads.filter((file) => file.sessionId === sessionId))
      if (downloads.length < PAGE_SIZE) break
    }
    return { api, files }
  }
}
