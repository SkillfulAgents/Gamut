export type HostBrowserProviderId = 'chrome' | 'browserbase' | 'platform' | 'steel' | 'tabtender'
/** The providers whose browsers run in a provider's cloud, not on this machine. */
export type CloudBrowserProviderId = Exclude<HostBrowserProviderId, 'chrome'>

export interface BrowserConnectionInfo {
  /** Full CDP WebSocket URL (for remote providers like Browserbase and Steel) */
  cdpUrl?: string
  /** Local CDP port (for local providers like Chrome — container resolves to CDP URL) */
  port?: number
  /** Host-filesystem path for downloads (local providers only) */
  downloadDir?: string
}

/** Debug info for screencast — page-level CDP URLs for direct connection */
export interface BrowserDebugInfo {
  /** Page-level WebSocket URLs keyed by page ID */
  pages: Array<{ id: string; url: string; wsUrl: string }>
}

export interface HostBrowserProviderStatus {
  id: HostBrowserProviderId
  name: string
  available: boolean
  reason?: string
}
