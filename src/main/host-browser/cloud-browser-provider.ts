import { GooglePasskeyRecovery } from './google-passkey-recovery'
import { HostBrowserProvider } from './host-browser-provider'
import { defineLiveSessions, openLiveSession, type LiveSessions, type RecordedSessionState } from './live-session'
import type { BrowserConnectionInfo, CloudBrowserProviderId } from './types'

/** How the container reaches a session. `watchable`: an endpoint that takes more than one connection, so passkey recovery can watch it too. */
export interface CloudConnection {
  cdpUrl: string
  watchable: boolean
}

/**
 * What asking the provider to end a session came to. `failed`: the request did
 * not get through (no answer, a 5xx, a 429), so the session may run on and
 * another try may work; `refused`: any other answer, which another try would get again.
 */
export type ReleaseOutcome = 'released' | 'refused' | 'failed'

/** A provider's sessions under one read of its account: a launch, a stop, or every stop at shutdown. */
export interface CloudAccount {
  /** How to reach a recorded session, when it still runs. */
  connect(sessionId: string): Promise<RecordedSessionState<CloudConnection>>
  /** A new session for the instance, on the agent's profile. */
  create(instanceId: string, agentId: string): Promise<{ sessionId: string; connection: CloudConnection }>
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
      connect: (recorded) => account.connect(recorded),
      create: () => account.create(instanceId, agentId),
      release: (unused) => account.release(unused, instanceId),
    })
    this.held.set(instanceId, sessionId)
    if (reused) console.log(`[${this.name}] Reusing session ${sessionId} for instance ${instanceId}`)

    // The observer of an earlier session goes before its replacement's is started.
    if (!reused) this.passkeyRecovery.stop(instanceId)
    if (connection.watchable) this.passkeyRecovery.watch(instanceId, connection.cdpUrl)
    return { cdpUrl: connection.cdpUrl }
  }

  /**
   * Stop the instance's browser, whichever process opened it: the recorded
   * session is taken and released, so of several stops one takes the record.
   * A stop that finds none asks the provider for a live session on the agent's
   * profile (`findUnrecorded`), and may release one another stop is releasing.
   */
  async stop(instanceId: string): Promise<void> {
    // A launch under way would create a session after this stop: wait for it, and release that.
    await this.launches.get(instanceId)?.catch(() => {})
    await this.stopWith(instanceId, await this.account())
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
    await Promise.all(instanceIds.map((id) => this.stopWith(id, account, true)))
  }

  /** `ownOnly`: only the session this process launched. */
  private async stopWith(instanceId: string, account: CloudAccount | null, ownOnly = false): Promise<void> {
    this.passkeyRecovery.stop(instanceId)
    const own = this.held.get(instanceId)
    this.held.delete(instanceId)
    // Without the account nothing can be released, so the record stays: the
    // next launch uses the session, or a stop that has the account releases it.
    if (!account) return

    let sessionId: string | null
    try {
      sessionId = ownOnly ? (own ? await this.liveSessions.take(instanceId, own) : null) : await this.liveSessions.take(instanceId)
    } catch (error) {
      // What this process launched can still be released.
      console.error(`[${this.name}] Could not take the recorded session of ${instanceId}:`, error)
      sessionId = own ?? null
    }
    if (!sessionId && !ownOnly && account.findUnrecorded) {
      sessionId = await account.findUnrecorded(instanceId).catch((error: unknown) => {
        console.error(`[${this.name}] Could not look up the live session of ${instanceId}:`, error)
        return null
      })
    }
    if (!sessionId) return

    if ((await account.release(sessionId, instanceId)) === 'failed') {
      // Still running: recorded again, so the next launch uses it and the next stop releases it.
      await this.liveSessions.restore(instanceId, sessionId).catch(() => {})
    }
  }

  /** Whether the instance has a recorded session, whichever process opened it; with no instance, whether this process launched any. */
  async isRunning(instanceId?: string): Promise<boolean> {
    if (!instanceId) return this.held.size > 0
    return (await this.sessionOf(instanceId)) !== null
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
