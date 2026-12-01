import { createHash } from 'crypto'
import {
  getSettings,
  effectiveTabtenderApiKeyFrom,
  effectiveTabtenderUrlFrom,
  type AppSettings,
} from '@shared/lib/config/settings'
import { TabtenderApi, TabtenderApiError } from './tabtender-api'
import type { TabtenderSession } from './tabtender-schemas'
import { CloudBrowserProvider, type CloudAccount, type CloudConnection } from './cloud-browser-provider'
import { releaseOutcomeOf, type RecordedSessionState, type ReleaseOutcome } from './live-session'
import type { HostBrowserProviderStatus } from './types'

/**
 * How long a session may run. Tab Tender ends a session at its TTL and caps
 * it at the server's `sessions.maxTTL` (4 hours by default): a request over
 * the cap is refused with the cap in the message, and the session is created
 * again at the cap.
 */
export const TABTENDER_SESSION_TTL_SECONDS = 6 * 60 * 60

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/**
 * The agent's named Tab Tender profile: `superagent-<agent id>`, or a digest
 * of the id when that is not a valid profile name (1–64 letters, digits, `-`
 * and `_`).
 */
export function tabtenderProfileName(agentId: string): string {
  const name = `superagent-${agentId}`
  if (PROFILE_NAME_RE.test(name)) return name
  return `superagent-${createHash('sha256').update(agentId).digest('hex').slice(0, 32)}`
}

/** The server's cap in a refused TTL ("… exceeds the maximum session TTL of 14400 seconds"), or null. */
export function maxTtlFrom(message: string): number | null {
  const match = message.match(/maximum session TTL of (\d+) seconds/)
  return match ? Number(match[1]) : null
}

function apiFrom(settings: Pick<AppSettings, 'apiKeys'>): TabtenderApi | null {
  const baseUrl = effectiveTabtenderUrlFrom(settings)
  const apiKey = effectiveTabtenderApiKeyFrom(settings)
  return baseUrl && apiKey ? new TabtenderApi(baseUrl, apiKey) : null
}

/**
 * Tab Tender (https://github.com/SkillfulAgents/tabtender): a self-hosted
 * browser session server, one native Chrome per session, reached by URL with
 * an API key. Each agent's browser is one Tab Tender session on the agent's
 * named profile, which persists on the server, so the agent stays signed in
 * from one browser to the next. A named profile is locked while a session
 * holds it (`profile_in_use`): that session is the agent's browser from before
 * the app restarted, and is used again.
 *
 * The container is handed the session's `cdpUrl`: its CDP endpoint with a
 * token for that one session in the query, so the API key never reaches it.
 * The token stays the same for the session's life (any read of the session
 * returns the same URL), and stops working when the session ends. Tab Tender
 * builds the URL for the address it was reached at, so the server URL must be
 * one the container can reach too (a tunnel or LAN address, not loopback).
 *
 * Tab Tender serves no page-level endpoints, so there is no `getDebugInfo`:
 * the container finds pages over the browser-level endpoint.
 *
 * An instance's profile key is its agent's id: the routes pass the agent's id
 * as the instance id too.
 */
export class TabtenderProvider extends CloudBrowserProvider {
  readonly id = 'tabtender' as const
  readonly name = 'Tab Tender'
  protected readonly accountMissing = 'Tab Tender server URL and API key must be configured'

  async detect(): Promise<HostBrowserProviderStatus> {
    const settings = await getSettings()
    if (!effectiveTabtenderUrlFrom(settings)) {
      return { id: this.id, name: this.name, available: false, reason: 'Server URL not configured' }
    }
    if (!effectiveTabtenderApiKeyFrom(settings)) {
      return { id: this.id, name: this.name, available: false, reason: 'API key not configured' }
    }
    return { id: this.id, name: this.name, available: true }
  }

  protected async account(): Promise<CloudAccount | null> {
    const api = apiFrom(await getSettings())
    if (!api) return null
    return {
      connect: (sessionId) => this.connectTo(api, sessionId),
      create: (_instanceId, profileKey) => this.createOn(api, tabtenderProfileName(profileKey)),
      release: (sessionId) => this.end(api, sessionId),
      // A browser opened before the app restarted, which the container kept using and now asks to stop.
      findUnrecorded: async (instanceId) => (await this.liveSessionOn(api, tabtenderProfileName(instanceId)))?.id ?? null,
    }
  }

  /** A recorded session while it runs. */
  private async connectTo(api: TabtenderApi, sessionId: string): Promise<RecordedSessionState<CloudConnection>> {
    let session: TabtenderSession
    try {
      session = await api.getSession(sessionId)
    } catch (error) {
      // Gone: ended over ten minutes ago, or the server restarted (sessions do not survive it).
      return { state: error instanceof TabtenderApiError && error.status === 404 ? 'ended' : 'unknown' }
    }
    if (session.status !== 'running' && session.status !== 'starting') return { state: 'ended' }
    return session.cdpUrl ? { state: 'running', connection: { cdpUrl: session.cdpUrl, watchable: true } } : { state: 'unknown' }
  }

  private async createOn(api: TabtenderApi, profile: string): Promise<{ sessionId: string; connection: CloudConnection; found: boolean }> {
    let session: TabtenderSession
    let found = false
    try {
      session = await this.createSession(api, profile)
    } catch (error) {
      if (!(error instanceof TabtenderApiError) || error.code !== 'profile_in_use') throw error
      // A session holds the agent's profile: its browser from before the app restarted.
      const holder = await this.liveSessionOn(api, profile)
      if (!holder) throw error
      console.log(`[TabtenderProvider] Using live session ${holder.id} on profile ${profile}`)
      session = holder
      found = true
    }
    if (!session.cdpUrl) throw new Error(`Tab Tender session ${session.id} has no CDP URL (status ${session.status})`)
    console.log(`[TabtenderProvider] Session ${session.id} on profile ${session.profile}`)
    return { sessionId: session.id, connection: { cdpUrl: session.cdpUrl, watchable: true }, found }
  }

  /** Create a session for the TTL asked for, or at the server's cap when it names one below it. */
  private async createSession(api: TabtenderApi, profile: string): Promise<TabtenderSession> {
    try {
      return await api.createSession({ profile, ttlSeconds: TABTENDER_SESSION_TTL_SECONDS })
    } catch (error) {
      if (!(error instanceof TabtenderApiError) || error.code !== 'validation_error') throw error
      const cap = maxTtlFrom(error.message)
      if (!cap || cap >= TABTENDER_SESSION_TTL_SECONDS) throw error
      return api.createSession({ profile, ttlSeconds: cap })
    }
  }

  private async liveSessionOn(api: TabtenderApi, profile: string): Promise<TabtenderSession | null> {
    const sessions = await api.listSessions()
    return sessions.find((s) => s.profile === profile && (s.status === 'running' || s.status === 'starting')) ?? null
  }

  /** End a session: Tab Tender shuts the browser down cleanly, and its profile stays for the next one. */
  private async end(api: TabtenderApi, sessionId: string): Promise<ReleaseOutcome> {
    try {
      await api.deleteSession(sessionId)
      console.log(`[TabtenderProvider] Ended session ${sessionId}`)
      return 'released'
    } catch (error) {
      console.error(`[TabtenderProvider] Error ending session ${sessionId}:`, error)
      return error instanceof TabtenderApiError ? releaseOutcomeOf(error.status) : 'failed'
    }
  }
}
