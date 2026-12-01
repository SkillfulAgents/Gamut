import { appState, defineNamespace, type Revision } from '@shared/lib/app-state'
import { getSettings, effectiveSteelApiKeyFrom, type AppSettings } from '@shared/lib/config/settings'
import { getOrCreateMapping, readContextMapping, replaceContextMapping } from './context-map-store'
import { SteelApi, SteelApiError } from './steel-api'
import { steelPendingSaveSchema, type SteelSession } from './steel-schemas'
import { CloudBrowserProvider, type CloudAccount, type CloudConnection } from './cloud-browser-provider'
import { releaseOutcomeOf, type RecordedSessionState, type ReleaseOutcome } from './live-session'
import { DownloadTooLargeError, DownloadsUnsupportedError, MAX_BROWSER_DOWNLOAD_BYTES, SessionNotOwnedError, assertSessionOwned, findStoredDownload } from './downloads'
import type { BrowserDownloadRef, HostBrowserProviderStatus, StoredDownload } from './types'

/**
 * How long a session may run. Steel releases a session at its timeout (5
 * minutes when none is given), and each plan caps it (Launch 15 minutes,
 * Scale 1 hour, Enterprise 24 hours): a request over the cap is refused with
 * the cap in the message, and the session is created again at the cap.
 */
export const STEEL_SESSION_TIMEOUT_MS = 6 * 60 * 60 * 1000

/** How long a launch waits for the agent's profile while its first session holds it (`profile_not_ready`). */
export const STEEL_PROFILE_WAIT_MS = 60_000
const PROFILE_RETRY_MIN_MS = 500
const PROFILE_RETRY_MAX_MS = 2_000
/**
 * How long a launch waits for Steel to save the profile from the agent's last
 * session (measured: 0.2–2.5 s after the release).
 */
export const STEEL_PROFILE_SAVE_WAIT_MS = 30_000
const SAVE_POLL_MS = 500

/**
 * Profile id → the session Steel is saving it from, recorded when a session is
 * seen ending and consumed once the save is seen. Kept past the save wait so a
 * launch in any process waits for it; gone once no launch would.
 */
const pendingSaves = defineNamespace({
  name: 'browser:steel:pending-save',
  consistency: 'strong',
  schema: steelPendingSaveSchema,
  expiry: { ttlMs: 5 * 60_000, onUpdate: 'reset' },
})

function steelApiFrom(settings: Pick<AppSettings, 'apiKeys'>): SteelApi | null {
  const apiKey = effectiveSteelApiKeyFrom(settings)
  return apiKey ? new SteelApi(apiKey) : null
}

/** Session options from the Steel settings (CAPTCHA solving, Steel proxies). */
export function steelSessionOptionsFrom(settings: Pick<AppSettings, 'app'>): Record<string, unknown> {
  const app = settings.app ?? {}
  const options: Record<string, unknown> = {}
  if (app.steelSolveCaptcha) options.solveCaptcha = true
  if (app.steelProxies) {
    const geolocation: Record<string, string> = {}
    if (app.steelProxyCountry) geolocation.country = app.steelProxyCountry
    if (app.steelProxyState) geolocation.state = app.steelProxyState
    if (app.steelProxyCity) geolocation.city = app.steelProxyCity
    options.useProxy = Object.keys(geolocation).length > 0 ? { geolocation } : true
  }
  return options
}

/** The plan's cap in a refused timeout ("Set 'timeout' to 900000 or less"), or null. */
export function planTimeoutCapFrom(message: string): number | null {
  const ms = message.match(/'timeout' to (\d+) or less/)
  if (ms) return Number(ms[1])
  const span = message.match(/maximum of (\d+) (minute|hour)s?/)
  if (span) return Number(span[1]) * (span[2] === 'hour' ? 3_600_000 : 60_000)
  return null
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A session file's name under `/files` (`/files/report.pdf` → `report.pdf`). */
function storedName(filePath: string): string {
  return filePath.replace(/^\/?files\//, '')
}

/** The timeout one launch asks for: lowered to the plan's cap once Steel names it. */
interface SessionTimeout { ms: number }

/**
 * Steel cloud browsers (https://steel.dev), one Steel session per agent's
 * browser. Each agent keeps a Steel profile (cookies, storage, the user data
 * directory) that a session loads and saves again when it ends, so the agent
 * stays signed in from one browser to the next.
 *
 * Steel saves a profile a second or two after the session ends (released,
 * timed out, or its browser closed), and lets a session load the profile in
 * the meantime: that session starts from the state before, and saves it back
 * over the newer one when it ends. So a session seen ending is recorded
 * (before its release is sent), and the agent's next launch waits until the
 * profile names it as its source. Only the session that created a profile
 * holds it (`profile_not_ready`) until saved; any number of sessions can load
 * it once it is.
 *
 * The container is handed the session's `websocketUrl`: a CDP endpoint signed
 * with a token for that one session, so the account's API key never reaches
 * it. The endpoint takes any number of connections (agent-browser, the
 * screencast, a download) and the session outlives them; it ends when it is
 * released, at its timeout, or when a client closes the browser.
 *
 * Steel serves no page-level CDP endpoints, so there is no `getDebugInfo`: the
 * container finds pages over the browser-level endpoint.
 *
 * An instance's profile key is its agent's id: the routes pass the agent's id
 * as the instance id too.
 */
export class SteelProvider extends CloudBrowserProvider {
  readonly id = 'steel' as const
  readonly name = 'Steel'
  protected readonly accountMissing = 'Steel API key must be configured'

  /**
   * The URL this process last handed over for each instance, and its session.
   * Every read of a session signs a new one: handing the same one back keeps
   * agent-browser on the connection it has.
   */
  private readonly handedOver = new Map<string, { sessionId: string; cdpUrl: string }>()

  async detect(): Promise<HostBrowserProviderStatus> {
    if (!effectiveSteelApiKeyFrom(await getSettings())) {
      return { id: this.id, name: this.name, available: false, reason: 'API key not configured' }
    }
    return { id: this.id, name: this.name, available: true }
  }

  /**
   * The downloads in the session's `/files` folder: Steel saves every download
   * there whatever path the browser is given (under the page's name, or the
   * guid under `allowAndName`), and keeps them after the session ends.
   */
  override async listDownloads(agentId: string, sessionId: string): Promise<StoredDownload[]> {
    const steel = await this.steelForSession(agentId, sessionId)
    return (await steel.listSessionFiles(sessionId)).map((file) => ({ name: storedName(file.path), size: file.size ?? null }))
  }

  override async readDownload(agentId: string, sessionId: string, download: BrowserDownloadRef): Promise<ReadableStream<Uint8Array> | null> {
    const steel = await this.steelForSession(agentId, sessionId)
    const stored = findStoredDownload(await steel.listSessionFiles(sessionId), (file) => file.path, download)
    if (!stored) return null
    if (stored.size != null && stored.size > MAX_BROWSER_DOWNLOAD_BYTES) throw new DownloadTooLargeError(stored.size)
    return steel.readSessionFile(sessionId, stored.path)
  }

  /** The account's API, once the session is checked to be on the agent's profile (it keeps `profileId` once released). */
  private async steelForSession(agentId: string, sessionId: string): Promise<SteelApi> {
    const steel = steelApiFrom(await getSettings())
    if (!steel) throw new DownloadsUnsupportedError('No Steel API key is configured')
    let session: SteelSession
    try {
      session = await steel.getSession(sessionId)
    } catch (error) {
      if (error instanceof SteelApiError && error.status === 404) throw new SessionNotOwnedError()
      throw error
    }
    assertSessionOwned(session.profileId, await readContextMapping('steel', agentId))
    return steel
  }

  protected async account(): Promise<CloudAccount | null> {
    // One read for the account and the options a new session takes.
    const settings = await getSettings()
    const steel = steelApiFrom(settings)
    if (!steel) return null
    return {
      connect: (sessionId, instanceId) => this.connectTo(steel, sessionId, instanceId),
      create: (instanceId, profileKey) => this.createOn(steel, instanceId, profileKey, steelSessionOptionsFrom(settings)),
      release: (sessionId, instanceId) => this.release(steel, sessionId, instanceId),
      // A browser opened before the app restarted, which the container kept using and now asks to stop.
      findUnrecorded: async (instanceId) => {
        const profileId = await readContextMapping('steel', instanceId)
        return profileId ? ((await steel.findLiveSessionOnProfile(profileId))?.id ?? null) : null
      },
    }
  }

  /**
   * A recorded session while it is live, read afresh (its URL, signed now).
   * One that timed out or whose browser was closed: Steel is saving the
   * profile from it, which the next session on the profile waits for.
   */
  private async connectTo(steel: SteelApi, sessionId: string, instanceId: string): Promise<RecordedSessionState<CloudConnection>> {
    let session: SteelSession
    try {
      session = await steel.getSession(sessionId)
    } catch (error) {
      if (error instanceof SteelApiError && error.status === 404) {
        this.forget(instanceId, sessionId)
        return { state: 'ended' }
      }
      // Steel did not answer. The browser the container has is the best guess.
      const handed = this.handedOver.get(instanceId)
      return handed?.sessionId === sessionId ? { state: 'running', connection: { cdpUrl: handed.cdpUrl, watchable: true } } : { state: 'unknown' }
    }
    if (session.status === 'live') return { state: 'running', connection: this.handOver(instanceId, session) }
    this.forget(instanceId, sessionId)
    if (session.profileId) await this.recordPendingSave(session.profileId, session.id)
    return { state: 'ended' }
  }

  private async createOn(steel: SteelApi, instanceId: string, profileKey: string, options: Record<string, unknown>): Promise<{ sessionId: string; connection: CloudConnection; found: boolean }> {
    const { session, found } = await this.sessionFor(steel, profileKey, options)
    console.log(`[SteelProvider] Session ${session.id} on profile ${session.profileId} for ${profileKey}`)
    return { sessionId: session.id, connection: this.handOver(instanceId, session), found }
  }

  /** The URL for the instance's session: the one handed over already, while it is still that session's. */
  private handOver(instanceId: string, session: SteelSession): CloudConnection {
    const handed = this.handedOver.get(instanceId)
    const cdpUrl = handed?.sessionId === session.id ? handed.cdpUrl : session.websocketUrl
    this.handedOver.set(instanceId, { sessionId: session.id, cdpUrl })
    return { cdpUrl, watchable: true }
  }

  private forget(instanceId: string, sessionId: string): void {
    if (this.handedOver.get(instanceId)?.sessionId === sessionId) this.handedOver.delete(instanceId)
  }

  /** A session on the agent's profile; `found`: a live one already there, which this launch did not open. */
  private async sessionFor(steel: SteelApi, profileKey: string, options: Record<string, unknown>): Promise<{ session: SteelSession; found: boolean }> {
    const timeout: SessionTimeout = { ms: STEEL_SESSION_TIMEOUT_MS }

    const mapped = await readContextMapping('steel', profileKey)
    if (mapped) {
      await this.profileSaved(steel, mapped)
      // Steel lets any number of sessions load a profile. A live one no record
      // names is the agent's own browser from before the app restarted (or a
      // release that failed): it is used again, rather than a second browser
      // opened beside it.
      const live = await this.liveSessionOn(steel, mapped)
      return live ? { session: live, found: true } : this.sessionOnProfile(steel, profileKey, mapped, options, timeout)
    }

    // An agent's first session creates its profile, and the mapping is committed
    // from it; getOrCreateMapping runs `create` at most once per key at a time.
    const first: { session?: SteelSession } = {}
    let profileId: string
    try {
      profileId = await getOrCreateMapping('steel', profileKey, async () => {
        const session = await this.createSession(steel, { ...options, persistProfile: true }, timeout)
        first.session = session
        if (!session.profileId) throw new Error(`Steel created session ${session.id} without a profile`)
        console.log(`[SteelProvider] Created profile ${session.profileId} for ${profileKey}`)
        return session.profileId
      })
    } catch (error) {
      // The session was created (and is billed) but is no one's browser.
      if (first.session) await steel.releaseSession(first.session.id).catch(() => {})
      throw error
    }

    const session = first.session
    if (session && session.profileId === profileId) return { session, found: false }
    // Another process mapped this agent first: its profile is the agent's.
    if (session) await steel.releaseSession(session.id).catch(() => {})
    return this.sessionOnProfile(steel, profileKey, profileId, options, timeout)
  }

  /**
   * A session on the agent's profile. While the profile's first session holds
   * it (`profile_not_ready`), that session, live and unknown to this process,
   * is the agent's browser from before the app restarted: it is used again;
   * once released, the launch waits for the save. A profile Steel no longer
   * has is replaced.
   */
  private async sessionOnProfile(
    steel: SteelApi,
    profileKey: string,
    initialProfileId: string,
    options: Record<string, unknown>,
    timeout: SessionTimeout,
  ): Promise<{ session: SteelSession; found: boolean }> {
    let profileId = initialProfileId
    const deadline = Date.now() + STEEL_PROFILE_WAIT_MS
    for (;;) {
      try {
        return { session: await this.createSession(steel, { ...options, profileId, persistProfile: true }, timeout), found: false }
      } catch (error) {
        if (!(error instanceof SteelApiError)) throw error
        if (error.code === 'profile_not_found') {
          const fresh = await this.createSession(steel, { ...options, persistProfile: true }, timeout)
          let committed: string
          try {
            if (!fresh.profileId) throw new Error(`Steel created session ${fresh.id} without a profile`)
            committed = await replaceContextMapping('steel', profileKey, profileId, fresh.profileId)
          } catch (replaceError) {
            await steel.releaseSession(fresh.id).catch(() => {})
            throw replaceError
          }
          console.log(`[SteelProvider] Profile ${profileId} of ${profileKey} is gone; now ${committed}`)
          if (committed === fresh.profileId) return { session: fresh, found: false }
          await steel.releaseSession(fresh.id).catch(() => {})
          profileId = committed
          continue
        }
        if (error.code !== 'profile_not_ready') throw error
        // The profile's first session holds it until it is saved.
        const holder = await this.liveSessionOn(steel, profileId)
        if (holder) return { session: holder, found: true }
        if (Date.now() >= deadline) throw error
        const retryAfterMs = (error.retryAfterSeconds ?? 2) * 1000
        await sleep(Math.min(Math.max(retryAfterMs, PROFILE_RETRY_MIN_MS), PROFILE_RETRY_MAX_MS))
      }
    }
  }

  /** Record that Steel is saving `profileId` from `sessionId`; the revision withdraws it if the release fails. */
  private async recordPendingSave(profileId: string, sessionId: string): Promise<Revision> {
    return (await appState().set(pendingSaves.key(profileId), { sessionId })).revision
  }

  /**
   * Wait until the profile is saved from the session last seen ending on it,
   * if any. Past the wait the launch goes on, and says so: the browser may
   * then open without what that last session changed.
   */
  private async profileSaved(steel: SteelApi, profileId: string): Promise<void> {
    const key = pendingSaves.key(profileId)
    const pending = await appState().get(key)
    if (!pending) return
    const { sessionId } = pending.value
    const deadline = Date.now() + STEEL_PROFILE_SAVE_WAIT_MS
    for (;;) {
      try {
        const profile = await steel.getProfile(profileId)
        if (profile.sourceSessionId === sessionId && profile.status === 'READY') break
      } catch (error) {
        // Gone: the create that follows replaces it.
        if (error instanceof SteelApiError && error.status === 404) break
      }
      if (Date.now() >= deadline) {
        console.error(`[SteelProvider] Profile ${profileId} not saved from session ${sessionId} after ${STEEL_PROFILE_SAVE_WAIT_MS} ms; opening it anyway`)
        break
      }
      await sleep(SAVE_POLL_MS)
    }
    // Only this record: a save recorded since stays for the launch after.
    await appState().consume(key, { revision: pending.revision })
  }

  /** A live session on the profile, read afresh (its own URL, signed now). */
  private async liveSessionOn(steel: SteelApi, profileId: string): Promise<SteelSession | null> {
    const listed = await steel.findLiveSessionOnProfile(profileId)
    if (!listed) return null
    const session = await steel.getSession(listed.id)
    if (session.status !== 'live') return null
    console.log(`[SteelProvider] Using live session ${session.id} on profile ${profileId}`)
    return session
  }

  /**
   * Create a session for `timeout.ms`. Refused as over the plan's cap, it is
   * created at the cap, and the cap stands for the rest of the launch.
   */
  private async createSession(steel: SteelApi, body: Record<string, unknown>, timeout: SessionTimeout): Promise<SteelSession> {
    try {
      return await steel.createSession({ ...body, timeout: timeout.ms })
    } catch (error) {
      if (!(error instanceof SteelApiError) || error.code !== 'session_timeout_exceeded') throw error
      const cap = planTimeoutCapFrom(error.message)
      if (!cap || cap >= timeout.ms) throw error
      timeout.ms = cap
      return steel.createSession({ ...body, timeout: cap })
    }
  }

  /**
   * Release a session: Steel then saves its profile for the agent's next
   * browser. The save is recorded first, so a launch from here on waits for
   * it instead of loading the profile mid-release. Unrecorded, the session is
   * not released: it stays the agent's browser for a stop that can record
   * the save. A release that fails withdraws the record: the session is still live.
   */
  private async release(steel: SteelApi, sessionId: string, instanceId: string): Promise<ReleaseOutcome> {
    let profileId: string | null
    let revision: Revision | null = null
    try {
      profileId = await readContextMapping('steel', instanceId)
      if (profileId) revision = await this.recordPendingSave(profileId, sessionId)
    } catch (error) {
      console.error(`[SteelProvider] Could not record the profile save of session ${sessionId}; it is not released yet:`, error)
      return 'failed'
    }
    try {
      await steel.releaseSession(sessionId)
      console.log(`[SteelProvider] Released session ${sessionId}`)
      this.forget(instanceId, sessionId)
      return 'released'
    } catch (error) {
      console.error(`[SteelProvider] Error releasing session ${sessionId}:`, error)
      if (profileId && revision) await appState().consume(pendingSaves.key(profileId), { revision }).catch(() => {})
      return error instanceof SteelApiError ? releaseOutcomeOf(error.status) : 'failed'
    }
  }

}
