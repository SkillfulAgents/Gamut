import { GooglePasskeyRecovery } from './google-passkey-recovery'
import { HostBrowserProvider } from './host-browser-provider'
import { closeLiveSession, defineLiveSessions, openLiveSession, type LiveSessions, type RecordedSessionState, type ReleaseOutcome } from './live-session'
import type { BrowserConnectionInfo, CloudBrowserProviderId, HostBrowserSessionState } from './types'

/** How the container reaches a session. `watchable`: an endpoint that takes more than one connection, so passkey recovery can watch it too. */
export interface CloudConnection {
  cdpUrl: string
  watchable: boolean
}

/** A provider's sessions under one read of its account: a launch, a stop, or every stop at shutdown. */
export interface CloudAccount {
  /** How to reach one of the instance's recorded sessions, when it still runs. */
  connect(sessionId: string, instanceId: string): Promise<RecordedSessionState<CloudConnection>>
  /**
   * A session for the instance on the agent's profile: a new one, or (`found`)
   * a live one the provider found there, which this launch did not open.
   */
  create(instanceId: string, agentId: string): Promise<{ sessionId: string; connection: CloudConnection; found?: boolean }>
  /** Asks the provider to end one of the instance's sessions. Never throws. */
  release(sessionId: string, instanceId: string): Promise<ReleaseOutcome>
  /**
   * The agent's live session when no record names one: a browser opened before
   * the app restarted, which an in-memory AppState has forgotten. Only a
   * provider that can look it up on the agent's profile has it.
   */
  findUnrecorded?(instanceId: string): Promise<string | null>
}

/**
 * A browser in a provider's cloud. The container's open and its close can
 * reach different processes, so the session an agent has is the one recorded
 * in AppState (`live-session.ts`), not the one a process remembers. Launch,
 * stop and the record are handled here once; a provider supplies its account
 * (`CloudAccount`): how to reach, create and release one of its sessions.
 */
export abstract class CloudBrowserProvider extends HostBrowserProvider {
  abstract override readonly id: CloudBrowserProviderId

  /** Why a launch cannot run without the account. */
  protected abstract readonly accountMissing: string

  /** The provider's account, from one settings read; null while it is not configured. */
  protected abstract account(): Promise<CloudAccount | null>

  protected readonly passkeyRecovery = new GooglePasskeyRecovery()
  /** The session of each instance this process launched, for `stopAll`. Another process may have replaced it since: the record says. */
  private readonly held = new Map<string, string>()
  /** Launches under way, so a second open for the instance joins the first instead of creating another session. */
  private readonly launches = new Map<string, Promise<BrowserConnectionInfo>>()
  private records: LiveSessions | undefined

  /** Made on first use: a subclass's `id` is set only after this class's constructor ran. */
  private get liveSessions(): LiveSessions {
    return (this.records ??= defineLiveSessions(this.id))
  }

  launch(instanceId: string, _options?: Record<string, string>, agentId?: string): Promise<BrowserConnectionInfo> {
    const pending = this.launches.get(instanceId)
    if (pending) return pending
    const launch = this.launchOnce(instanceId, agentId || instanceId).finally(() => {
      this.launches.delete(instanceId)
    })
    this.launches.set(instanceId, launch)
    return launch
  }

  private async launchOnce(instanceId: string, agentId: string): Promise<BrowserConnectionInfo> {
    const account = await this.account()
    if (!account) throw new Error(this.accountMissing)

    // The session the agent has, whichever process opened it; a new one only when it has none that runs.
    const { sessionId, connection, reused } = await openLiveSession<CloudConnection>(this.liveSessions, instanceId, {
      connect: (recorded) => account.connect(recorded, instanceId),
      create: () => account.create(instanceId, agentId),
      release: (unused) => account.release(unused, instanceId),
    })
    this.held.set(instanceId, sessionId)
    if (reused) console.log(`[${this.name}] Reusing session ${sessionId} for instance ${instanceId}`)

    // The observer of an earlier session goes before its replacement's is started.
    if (!reused) this.passkeyRecovery.stop(instanceId)
    if (connection.watchable) this.passkeyRecovery.watch(instanceId, connection.cdpUrl)
    const info: BrowserConnectionInfo = { cdpUrl: connection.cdpUrl }
    // The container uses this ID to retrieve downloads from providers that keep a readable copy.
    if (this.readDownload) info.sessionId = sessionId
    return info
  }

  /**
   * Stop the instance's browser, whichever process opened it, in the agent's
   * turn (`closeLiveSession`): after an open under way anywhere, and before
   * the next. A stop that finds no record asks the provider for a live
   * session on the agent's profile (`findUnrecorded`).
   */
  stop(instanceId: string): Promise<void> {
    return this.stopWith(instanceId, 'profile')
  }

  override stopRecorded(instanceId: string): Promise<void> {
    return this.stopWith(instanceId, 'recorded')
  }

  /**
   * Stops the sessions this process launched, while each is still its agent's:
   * one another process replaced since is that process's to stop.
   */
  async stopAll(): Promise<void> {
    const instanceIds = Array.from(this.held.keys())
    if (instanceIds.length === 0) return
    // One read for the whole batch.
    const account = await this.account()
    await Promise.all(instanceIds.map((id) => this.stopWith(id, 'owned', account)))
  }

  private async stopWith(instanceId: string, scope: 'profile' | 'recorded' | 'owned', batchAccount?: CloudAccount | null): Promise<void> {
    await this.launches.get(instanceId)?.catch(() => {})
    const own = this.held.get(instanceId)
    const account = batchAccount === undefined ? await this.account() : batchAccount
    this.passkeyRecovery.stop(instanceId)
    if (!account || (scope === 'owned' && !own)) return

    const findUnrecorded = scope === 'profile' && account.findUnrecorded?.bind(account)
    await closeLiveSession(this.liveSessions, instanceId, {
      release: (sessionId) => account.release(sessionId, instanceId),
      findUnrecorded: findUnrecorded ? () => findUnrecorded(instanceId).catch((error: unknown) => {
        console.error(`[${this.name}] Could not look up the live session of ${instanceId}:`, error)
        return null
      }) : undefined,
    }, scope === 'owned' ? own : undefined)
    // A failed lease or record read leaves shutdown able to retry this session.
    if (this.held.get(instanceId) === own) this.held.delete(instanceId)
  }

  /**
   * Whether a stop has anything to do for the instance, whichever process
   * opened its browser: a session recorded or still to release, or an open
   * under way. With no instance, whether this process launched any.
   */
  async isRunning(instanceId?: string): Promise<boolean> {
    if (!instanceId) return this.held.size > 0
    try {
      return (await this.liveSessions.busy(instanceId)) || (await this.liveSessions.read(instanceId)) !== null
    } catch (error) {
      console.error(`[${this.name}] Could not read the recorded session of ${instanceId}:`, error)
      return this.held.has(instanceId)
    }
  }

  /**
   * Whether the instance's browser still runs, as the provider says of the
   * recorded session (it times sessions out). With no record, a provider that
   * can look up the agent's live session is asked (`findUnrecorded`); one that
   * cannot, cannot tell. A record left naming no session was stopped.
   */
  override async sessionState(instanceId: string): Promise<HostBrowserSessionState> {
    try {
      const account = await this.account()
      if (!account) return 'unknown'
      const recorded = await this.liveSessions.read(instanceId)
      if (recorded && !recorded.sessionId) return 'ended'
      const sessionId = recorded?.sessionId ?? (account.findUnrecorded ? await account.findUnrecorded(instanceId) : undefined)
      if (sessionId === undefined) return 'unknown'
      if (sessionId === null) return 'ended'
      return (await account.connect(sessionId, instanceId)).state
    } catch (error) {
      console.error(`[${this.name}] Could not read the session state of ${instanceId}:`, error)
      return 'unknown'
    }
  }

  /** The instance's session: the recorded one, or this process's own when the record cannot be read. */
  protected async sessionOf(instanceId: string): Promise<string | null> {
    try {
      return (await this.liveSessions.read(instanceId))?.sessionId ?? null
    } catch (error) {
      console.error(`[${this.name}] Could not read the recorded session of ${instanceId}:`, error)
      return this.held.get(instanceId) ?? null
    }
  }
}
