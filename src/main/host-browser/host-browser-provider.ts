import type { BrowserConnectionInfo, BrowserDebugInfo, BrowserDownloadRef, HostBrowserProviderId, HostBrowserProviderStatus, HostBrowserSessionState, StoredDownload } from './types'

/** A browser an agent's container drives over CDP: on this machine (Chrome) or in a provider's cloud (`CloudBrowserProvider`). */
export abstract class HostBrowserProvider {
  abstract readonly id: HostBrowserProviderId
  abstract readonly name: string

  /** Check if this provider is available (Chrome installed? API key configured?) */
  abstract detect(): Promise<HostBrowserProviderStatus>

  /** Launch/connect a browser instance. Returns CDP connection info. */
  abstract launch(instanceId: string, options?: Record<string, string>, agentId?: string): Promise<BrowserConnectionInfo>

  /** Get debug/screencast connection info for an active instance (optional — for remote providers) */
  getDebugInfo?(instanceId: string): Promise<BrowserDebugInfo | null>

  /** List files retained by the provider after verifying the named session belongs to this agent. */
  listDownloads?(agentId: string, sessionId: string): Promise<StoredDownload[]>
  /** Stream one file from the agent's session, returning null while it is unavailable. */
  readDownload?(agentId: string, sessionId: string, download: BrowserDownloadRef): Promise<ReadableStream<Uint8Array> | null>

  /** Stop a browser instance */
  abstract stop(instanceId: string): Promise<void>

  /** Stop recorded sessions under the same lease as launch, for providers shared across processes. */
  stopRecorded?(instanceId: string): Promise<void>

  /** Stop all instances this process holds */
  abstract stopAll(): Promise<void>

  /** Check if a browser instance is running (with no instance: whether any is) */
  abstract isRunning(instanceId?: string): Promise<boolean>

  /**
   * Whether the instance's browser still runs: as the provider says (a cloud
   * session), or as its process shows (Chrome on this machine). The container
   * asks when its connection to the browser dropped, which is how it notices a
   * browser that closed without the agent. `unknown` when it cannot be told.
   */
  sessionState?(instanceId: string): Promise<HostBrowserSessionState>
}
