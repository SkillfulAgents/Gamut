import {
  getSettings,
  getEffectiveBrowserbaseApiKey,
  effectiveBrowserbaseApiKeyFrom,
  effectiveBrowserbaseProjectIdFrom,
  type AppSettings,
} from '@shared/lib/config/settings'
import { getOrCreateMapping } from './context-map-store'
import { pageWsUrlFromDebuggerUrl } from './browserbase-live-view'
import { browserbaseSessionState } from './browserbase-session-status'
import type { CloudAccount, CloudConnection } from './cloud-browser-provider'
import { BrowserbaseHostProvider } from './browserbase-host-provider'
import { DownloadsUnsupportedError } from './downloads'
import { releaseOutcomeOf, type RecordedSessionState, type ReleaseOutcome } from './live-session'
import type { HostBrowserProviderStatus, BrowserDebugInfo } from './types'

const BROWSERBASE_API_BASE = 'https://api.browserbase.com/v1'

interface BrowserbaseSession {
  id: string
  connectUrl: string
  status: string
  keepAlive: boolean
}

interface BrowserbaseDebugResponse {
  wsUrl?: string
  pages?: Array<{
    id: string
    url: string
    debuggerUrl?: string
    debuggerFullscreenUrl?: string
  }>
}

/**
 * The Browserbase account one operation (a detection, a launch, a stop of
 * every session) uses, from one settings read. Not kept past it: the next
 * operation reads again.
 */
interface BrowserbaseCredentials {
  apiKey: string | undefined
  projectId: string | undefined
}

/** Both halves of the account, as a launch or a release needs them. */
interface BrowserbaseAccount {
  apiKey: string
  projectId: string
}

function credentialsFrom(settings: Pick<AppSettings, 'apiKeys'>): BrowserbaseCredentials {
  return { apiKey: effectiveBrowserbaseApiKeyFrom(settings), projectId: effectiveBrowserbaseProjectIdFrom(settings) }
}

export class BrowserbaseProvider extends BrowserbaseHostProvider {
  readonly id = 'browserbase' as const
  readonly name = 'Browserbase'
  protected readonly accountMissing = 'Browserbase API key and project ID must be configured'

  async detect(): Promise<HostBrowserProviderStatus> {
    const { apiKey, projectId } = credentialsFrom(await getSettings())

    if (!apiKey || !projectId) {
      return {
        id: this.id,
        name: this.name,
        available: false,
        reason: !apiKey ? 'API key not configured' : 'Project ID not configured',
      }
    }

    return { id: this.id, name: this.name, available: true }
  }

  protected async downloadsApi() {
    const apiKey = await getEffectiveBrowserbaseApiKey()
    if (!apiKey) throw new DownloadsUnsupportedError('No Browserbase API key is configured')
    return { base: BROWSERBASE_API_BASE, headers: { 'X-BB-API-Key': apiKey } }
  }

  protected async account(): Promise<CloudAccount | null> {
    // One read for the account and the stealth / proxy options a new session takes.
    const settings = await getSettings()
    const { apiKey, projectId } = credentialsFrom(settings)
    if (!apiKey || !projectId) return null
    const account = { apiKey, projectId }
    return {
      connect: (sessionId) => this.connectTo(sessionId, apiKey),
      create: (instanceId, agentId) => this.createSession(instanceId, agentId, settings, account),
      release: (sessionId) => this.release(sessionId, account),
    }
  }

  /** A recorded session while it runs: a fresh debug browser URL for the CDP connection. */
  private async connectTo(sessionId: string, apiKey: string): Promise<RecordedSessionState<CloudConnection>> {
    let session: BrowserbaseSession | null
    try {
      session = await this.fetchSession(sessionId, apiKey)
    } catch {
      return { state: 'unknown' }
    }
    if (!session) return { state: 'ended' }
    const state = browserbaseSessionState(session.status)
    if (state !== 'running') return { state }
    const debugUrl = await this.getDebugBrowserUrl(sessionId, apiKey)
    return debugUrl ? { state: 'running', connection: { cdpUrl: debugUrl, watchable: true } } : { state: 'unknown' }
  }

  /** A new session on the agent's context, with keepAlive so it survives agent-browser disconnecting. */
  private async createSession(
    instanceId: string,
    contextKey: string,
    settings: Pick<AppSettings, 'app'>,
    { apiKey, projectId }: BrowserbaseAccount,
  ): Promise<{ sessionId: string; connection: CloudConnection }> {
    // Get or create a persistent context for this agent (preserves cookies/storage across sessions)
    const contextId = await this.getOrCreateContext(contextKey, projectId, apiKey)

    // Build session creation payload with optional stealth & proxy settings
    const browserSettings: Record<string, unknown> = {
      context: { id: contextId, persist: true },
    }

    // Advanced Stealth Mode
    if (settings.app?.browserbaseAdvancedStealth) {
      browserSettings.advancedStealth = true
      if (settings.app.browserbaseStealthOs) {
        browserSettings.os = settings.app.browserbaseStealthOs
      }
    }

    const sessionPayload: Record<string, unknown> = { projectId, keepAlive: true, browserSettings }

    // Proxy configuration
    if (settings.app?.browserbaseProxies) {
      const { browserbaseProxyCountry, browserbaseProxyCity, browserbaseProxyState } = settings.app
      if (browserbaseProxyCountry || browserbaseProxyCity || browserbaseProxyState) {
        // Geolocation proxy
        const geolocation: Record<string, string> = {}
        if (browserbaseProxyCountry) geolocation.country = browserbaseProxyCountry
        if (browserbaseProxyState) geolocation.state = browserbaseProxyState
        if (browserbaseProxyCity) geolocation.city = browserbaseProxyCity
        sessionPayload.proxies = [{ type: 'browserbase', geolocation }]
      } else {
        // Simple built-in proxy (best-effort US)
        sessionPayload.proxies = true
      }
    }

    const response = await fetch(`${BROWSERBASE_API_BASE}/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BB-API-Key': apiKey,
      },
      body: JSON.stringify(sessionPayload),
    })

    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Failed to create Browserbase session: ${response.status} ${body}`)
    }

    const session = await response.json() as BrowserbaseSession
    console.log(`[BrowserbaseProvider] Created session ${session.id} for instance ${instanceId} (keepAlive: ${session.keepAlive})`)

    // Use the debug browser URL as the CDP endpoint (supports multiple connections,
    // unlike the connectUrl which is single-use)
    const debugUrl = await this.getDebugBrowserUrl(session.id, apiKey)
    // Fallback to connectUrl (single-use, but better than nothing)
    return { sessionId: session.id, connection: debugUrl ? { cdpUrl: debugUrl, watchable: true } : { cdpUrl: session.connectUrl, watchable: false } }
  }

  async getDebugInfo(instanceId: string): Promise<BrowserDebugInfo | null> {
    const sessionId = await this.sessionOf(instanceId)
    if (!sessionId) return null

    const apiKey = await getEffectiveBrowserbaseApiKey()
    if (!apiKey) return null

    const response = await fetch(`${BROWSERBASE_API_BASE}/sessions/${sessionId}/debug`, {
      headers: { 'X-BB-API-Key': apiKey },
    })

    if (!response.ok) {
      console.error(`[BrowserbaseProvider] Debug endpoint returned ${response.status} for session ${sessionId}`)
      return null
    }

    const debug = await response.json() as BrowserbaseDebugResponse
    if (!debug.pages || debug.pages.length === 0) return null

    const pages = debug.pages.flatMap((page) => {
      const wsUrl = pageWsUrlFromDebuggerUrl(page.debuggerUrl)
      return wsUrl ? [{ id: page.id, url: page.url, wsUrl }] : []
    })

    return { pages }
  }

  /** Asks Browserbase to end a session, and never throws (`ReleaseOutcome` says what each answer means). */
  private async release(sessionId: string, { apiKey, projectId }: BrowserbaseAccount): Promise<ReleaseOutcome> {
    try {
      const response = await fetch(`${BROWSERBASE_API_BASE}/sessions/${sessionId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BB-API-Key': apiKey,
        },
        body: JSON.stringify({ projectId, status: 'REQUEST_RELEASE' }),
      })
      if (response.ok) {
        console.log(`[BrowserbaseProvider] Released session ${sessionId}`)
        return 'released'
      }
      console.error(`[BrowserbaseProvider] Releasing session ${sessionId} was answered ${response.status}`)
      return releaseOutcomeOf(response.status)
    } catch (error) {
      console.error(`[BrowserbaseProvider] Error releasing session ${sessionId}:`, error)
      return 'failed'
    }
  }

  /** Get or create a Browserbase context for the given instance */
  private async getOrCreateContext(instanceId: string, projectId: string, apiKey: string): Promise<string> {
    // getOrCreateMapping dedups concurrent first-opens for the same instance so
    // we never create (and then orphan/leak) two paid contexts; it re-reads the
    // mapping and commits it with insert-if-absent.
    return getOrCreateMapping(this.id, instanceId, async () => {
      const response = await fetch(`${BROWSERBASE_API_BASE}/contexts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BB-API-Key': apiKey,
        },
        body: JSON.stringify({ projectId }),
      })

      if (!response.ok) {
        const body = await response.text()
        throw new Error(`Failed to create Browserbase context: ${response.status} ${body}`)
      }

      const context = await response.json() as { id: string }
      console.log(`[BrowserbaseProvider] Created context ${context.id} for instance ${instanceId}`)
      return context.id
    })
  }

  /** Get the debug browser-level WebSocket URL for a session */
  private async getDebugBrowserUrl(sessionId: string, apiKey: string): Promise<string | null> {
    try {
      const response = await fetch(`${BROWSERBASE_API_BASE}/sessions/${sessionId}/debug`, {
        headers: { 'X-BB-API-Key': apiKey },
      })

      if (!response.ok) {
        console.error(`[BrowserbaseProvider] Debug endpoint returned ${response.status} for session ${sessionId}`)
        return null
      }

      const debug = await response.json() as BrowserbaseDebugResponse
      return debug.wsUrl || null
    } catch (err) {
      console.error('[BrowserbaseProvider] Failed to get debug URL:', err)
      return null
    }
  }

  /** The session, or null when the account has none by that id (another account's, or one Browserbase no longer keeps). */
  private async fetchSession(sessionId: string, apiKey: string): Promise<BrowserbaseSession | null> {
    const response = await fetch(`${BROWSERBASE_API_BASE}/sessions/${sessionId}`, {
      headers: { 'X-BB-API-Key': apiKey },
    })

    if (response.status === 404) return null
    if (!response.ok) {
      throw new Error(`Failed to get session: ${response.status}`)
    }

    return response.json() as Promise<BrowserbaseSession>
  }
}
