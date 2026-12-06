export type HostBrowserProviderId = 'chrome' | 'browserbase' | 'platform' | 'steel' | 'tabtender'
/** The providers whose browsers run in a provider's cloud, not on this machine. */
export type CloudBrowserProviderId = Exclude<HostBrowserProviderId, 'chrome'>

export interface BrowserConnectionInfo {
  /** Full CDP WebSocket URL (for remote providers like Browserbase and Steel) */
  cdpUrl?: string
  /** Local CDP port (for local providers like Chrome — container resolves to CDP URL) */
  port?: number
  /**
   * The session ID a cloud provider accepts for download requests. The
   * container passes it back so any host process can serve the file.
   */
  sessionId?: string
}

/**
 * A download the browser made: by the CDP download's guid (the container sets
 * `allowAndName`, so the browser saves the file under it), or by the name a
 * listing gave (`StoredDownload.name`).
 */
export interface BrowserDownloadRef {
  guid: string
}

/** A file a cloud browser downloaded, as the provider keeps it. */
export interface StoredDownload {
  /** Its name in the provider's storage: the download's guid, or the page's name. */
  name: string
  size: number | null
}

/** Debug info for screencast — page-level CDP URLs for direct connection */
export interface BrowserDebugInfo {
  /** Page-level WebSocket URLs keyed by page ID */
  pages: Array<{ id: string; url: string; wsUrl: string }>
}

/** Whether a provider's session of an agent's browser still runs; `unknown` when the provider could not tell. */
export type HostBrowserSessionState = 'running' | 'ended' | 'unknown'

export interface HostBrowserProviderStatus {
  id: HostBrowserProviderId
  name: string
  available: boolean
  reason?: string
}
