import { getSettings, type AppSettings } from '@shared/lib/config/settings'
import { getPlatformAccessToken, platformAccessTokenFrom } from '@shared/lib/services/platform-auth-service'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { getOrCreateMapping } from './context-map-store'
import { pageWsUrlFromDebuggerUrl } from './browserbase-live-view'
import { browserbaseSessionState } from './browserbase-session-status'
import type { CloudAccount, CloudConnection } from './cloud-browser-provider'
import { BrowserbaseHostProvider } from './browserbase-host-provider'
import { DownloadsUnsupportedError } from './downloads'
import { releaseOutcomeOf, type RecordedSessionState, type ReleaseOutcome } from './live-session'
import type { HostBrowserProviderStatus, BrowserDebugInfo } from './types'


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

export class PlatformBrowserProvider extends BrowserbaseHostProvider {
  readonly id = 'platform' as const
  readonly name = 'Platform'
  protected readonly accountMissing = 'Not signed in to Platform — cannot use platform-managed Browserbase'

  async detect(): Promise<HostBrowserProviderStatus> {
    if (!getPlatformProxyBaseUrl()) {
      return {
        id: this.id,
        name: this.name,
        available: false,
        reason: 'proxy URL not configured',
      }
    }
    if (!(await getPlatformAccessToken())) {
      return {
        id: this.id,
        name: this.name,
        available: false,
        reason: 'sign in required',
      }
    }
    return { id: this.id, name: this.name, available: true }
  }

  protected async downloadsApi() {
    const token = await getPlatformAccessToken()
    if (!token) throw new DownloadsUnsupportedError('Not signed in to Platform')
    return {
      base: this.proxyBase(),
      headers: this.authHeaders(token),
      unsupportedOn404: "The platform's browser proxy does not serve the browser's downloads",
    }
  }

  protected async account(): Promise<CloudAccount | null> {
    // One read for the token and the stealth / proxy options a new session takes.
    const settings = await getSettings()
    const token = platformAccessTokenFrom(settings)
    if (!token) return null
    return {
      connect: (sessionId) => this.connectTo(sessionId, token),
      create: (instanceId, agentId) => this.createSession(instanceId, agentId, settings, token),
      release: (sessionId) => this.release(sessionId, token),
    }
  }

  /** A recorded session while it runs: a fresh debug browser URL for the CDP connection. */
  private async connectTo(sessionId: string, token: string): Promise<RecordedSessionState<CloudConnection>> {
    let session: BrowserbaseSession | null
    try {
      session = await this.fetchSession(sessionId, token)
    } catch {
      return { state: 'unknown' }
    }
    if (!session) return { state: 'ended' }
    const state = browserbaseSessionState(session.status)
    if (state !== 'running') return { state }
    const debugUrl = await this.getDebugBrowserUrl(sessionId, token)
    return debugUrl ? { state: 'running', connection: { cdpUrl: debugUrl, watchable: true } } : { state: 'unknown' }
  }

  /** A new session on the agent's context, with keepAlive so it survives agent-browser disconnecting. */
  private async createSession(
    instanceId: string,
    contextKey: string,
    settings: Pick<AppSettings, 'app'>,
    token: string,
  ): Promise<{ sessionId: string; connection: CloudConnection }> {
    const contextId = await this.getOrCreateContext(contextKey, token)

    const browserSettings: Record<string, unknown> = {
      context: { id: contextId, persist: true },
    }

    if (settings.app?.browserbaseAdvancedStealth) {
      browserSettings.advancedStealth = true
      if (settings.app.browserbaseStealthOs) {
        browserSettings.os = settings.app.browserbaseStealthOs
      }
    }

    const sessionPayload: Record<string, unknown> = { keepAlive: true, browserSettings }

    if (settings.app?.browserbaseProxies) {
      const { browserbaseProxyCountry, browserbaseProxyCity, browserbaseProxyState } = settings.app
      if (browserbaseProxyCountry || browserbaseProxyCity || browserbaseProxyState) {
        const geolocation: Record<string, string> = {}
        if (browserbaseProxyCountry) geolocation.country = browserbaseProxyCountry
        if (browserbaseProxyState) geolocation.state = browserbaseProxyState
        if (browserbaseProxyCity) geolocation.city = browserbaseProxyCity
        sessionPayload.proxies = [{ type: 'browserbase', geolocation }]
      } else {
        sessionPayload.proxies = true
      }
    }

    const response = await fetch(`${this.proxyBase()}/sessions`, {
      method: 'POST',
      headers: this.authHeaders(token, true),
      body: JSON.stringify(sessionPayload),
    })

    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Failed to create platform Browserbase session: ${response.status} ${body}`)
    }

    const session = await response.json() as BrowserbaseSession
    console.log(`[PlatformBrowserProvider] Created session ${session.id} for instance ${instanceId} (keepAlive: ${session.keepAlive})`)

    // The debug browser URL takes more than one connection; the connectUrl is single-use.
    const debugUrl = await this.getDebugBrowserUrl(session.id, token)
    return { sessionId: session.id, connection: debugUrl ? { cdpUrl: debugUrl, watchable: true } : { cdpUrl: session.connectUrl, watchable: false } }
  }

  async getDebugInfo(instanceId: string): Promise<BrowserDebugInfo | null> {
    const sessionId = await this.sessionOf(instanceId)
    if (!sessionId) return null

    const token = await getPlatformAccessToken()
    if (!token) return null

    const response = await fetch(`${this.proxyBase()}/sessions/${sessionId}/debug`, {
      headers: this.authHeaders(token),
    })

    if (!response.ok) {
      console.error(`[PlatformBrowserProvider] Debug endpoint returned ${response.status} for session ${sessionId}`)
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

  /** Asks the platform to end a session, and never throws (`ReleaseOutcome` says what each answer means). */
  private async release(sessionId: string, token: string): Promise<ReleaseOutcome> {
    try {
      const response = await fetch(`${this.proxyBase()}/sessions/${sessionId}`, {
        method: 'POST',
        headers: this.authHeaders(token, true),
        body: JSON.stringify({ status: 'REQUEST_RELEASE' }),
      })
      if (response.ok) {
        console.log(`[PlatformBrowserProvider] Released session ${sessionId}`)
        return 'released'
      }
      console.error(`[PlatformBrowserProvider] Releasing session ${sessionId} was answered ${response.status}`)
      return releaseOutcomeOf(response.status)
    } catch (error) {
      console.error(`[PlatformBrowserProvider] Error releasing session ${sessionId}:`, error)
      return 'failed'
    }
  }

  private proxyBase(): string {
    const base = getPlatformProxyBaseUrl()
    if (!base) {
      throw new Error('Platform proxy URL is not configured')
    }
    return `${base}/v1/browserbase`
  }

  private authHeaders(token: string, json = false): Record<string, string> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    if (json) headers['Content-Type'] = 'application/json'
    return headers
  }


  private async getOrCreateContext(contextKey: string, token: string): Promise<string> {
    // getOrCreateMapping dedups concurrent first-opens for the same key so we
    // never create (and then orphan/leak) two paid contexts; it re-reads the mapping
    // and commits it with insert-if-absent.
    return getOrCreateMapping(this.id, contextKey, async () => {
      const response = await fetch(`${this.proxyBase()}/contexts`, {
        method: 'POST',
        headers: this.authHeaders(token, true),
        body: JSON.stringify({}),
      })

      if (!response.ok) {
        const body = await response.text()
        throw new Error(`Failed to create platform Browserbase context: ${response.status} ${body}`)
      }

      const context = await response.json() as { id: string }
      console.log(`[PlatformBrowserProvider] Created context ${context.id} for ${contextKey}`)
      return context.id
    })
  }

  private async getDebugBrowserUrl(sessionId: string, token: string): Promise<string | null> {
    try {
      const response = await fetch(`${this.proxyBase()}/sessions/${sessionId}/debug`, {
        headers: this.authHeaders(token),
      })

      if (!response.ok) {
        console.error(`[PlatformBrowserProvider] Debug endpoint returned ${response.status} for session ${sessionId}`)
        return null
      }

      const debug = await response.json() as BrowserbaseDebugResponse
      return debug.wsUrl || null
    } catch (err) {
      console.error('[PlatformBrowserProvider] Failed to get debug URL:', err)
      return null
    }
  }

  /**
   * The session, or null when the proxy has none by that id: it answers 404
   * for a session once it has ended (measured 2026-12-04, a released one).
   */
  private async fetchSession(sessionId: string, token: string): Promise<BrowserbaseSession | null> {
    const response = await fetch(`${this.proxyBase()}/sessions/${sessionId}`, {
      headers: this.authHeaders(token),
    })

    if (response.status === 404) return null
    if (!response.ok) {
      throw new Error(`Failed to get session: ${response.status}`)
    }

    return response.json() as Promise<BrowserbaseSession>
  }
}
