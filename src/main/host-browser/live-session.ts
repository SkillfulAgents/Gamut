/**
 * Which cloud session an agent's browser is, for every process that serves the
 * tenant. A provider's own map says only what its process launched: the
 * container's open and its close can reach different processes, and a process
 * that starts over forgets while the session runs on. The record is what they
 * share, so a launch finds the browser the agent has instead of opening a
 * second one, and a stop releases it wherever it was opened.
 *
 * One record per agent and provider. Every open and stop of that browser runs
 * in the agent's turn, a lease over all processes: a session an open creates is
 * recorded before a stop can look, and a session a stop releases stays recorded
 * until the provider has answered. The record has no expiry: a session that
 * ended by itself is found out when the record is next used, and replaced.
 */
import { appState, defineLease, defineNamespace, type LeaseHolding, type Revision } from '@shared/lib/app-state'
import { withRetry } from '@shared/lib/utils/retry'
import { liveSessionSchema } from './live-session-schema'
import type { CloudBrowserProviderId } from './types'

/**
 * What asking the provider to end a session came to. `failed`: the request did
 * not get through (no answer, a 5xx, a 429, a credential the provider did not
 * take), so the session may run on and another try may work; `refused`: any
 * other answer, which another try would get again.
 */
export type ReleaseOutcome = 'released' | 'refused' | 'failed'

/** What a release the provider answered with `status` came to (a 2xx is `released`). */
export function releaseOutcomeOf(status: number): ReleaseOutcome {
  if (status >= 200 && status < 300) return 'released'
  return status >= 500 || status === 429 || status === 401 || status === 403 ? 'failed' : 'refused'
}

export interface LiveSession {
  /** The agent's browser; null while it has none. */
  readonly sessionId: string | null
  /** Sessions let go of whose release did not get through: the next stop asks again. */
  readonly unreleased: readonly string[]
}

export interface RecordedSession extends LiveSession {
  /** The write that recorded it: the next write lands only while the record is still this one. */
  readonly revision: Revision
}

/** The agent's turn. Renewed while its holder works, so it lapses only when the holder is gone. */
const turns = defineLease({ name: 'claim:browser-session', ttlMs: 30_000 })
/**
 * How long an open or a stop waits for another's turn: far longer than an
 * open takes, since a stop that gave up could leave a browser an open records
 * after it. A holder that is gone frees the turn within the lease's 30 s.
 */
const TURN_WAIT_MS = 10 * 60_000

export interface LiveSessions {
  /** Runs `work` in the instance's turn, waiting while another open or stop has it. */
  inTurn<T>(instanceId: string, work: (turn: LeaseHolding) => Promise<T>): Promise<T>
  read(instanceId: string): Promise<RecordedSession | null>
  /** Whether an open or a stop of the instance's browser is under way, in any process. */
  busy(instanceId: string): Promise<boolean>
  /**
   * Writes `next` over `replacing` (null: while there is no record), or removes
   * the record when `next` names no session. Throws when the record changed
   * since: only a holder whose turn lapsed meets one.
   */
  write(instanceId: string, next: LiveSession, replacing: RecordedSession | null): Promise<RecordedSession | null>
}

export function defineLiveSessions(provider: CloudBrowserProviderId): LiveSessions {
  const namespace = defineNamespace({
    name: `browser:${provider}:live-session`,
    consistency: 'strong',
    schema: liveSessionSchema,
    expiry: { ttlMs: null, onUpdate: 'keep' },
  })
  const changed = (instanceId: string) => new Error(`The browser record of ${instanceId} changed outside its turn`)
  return {
    async inTurn(instanceId, work) {
      const turn = await turns.acquireWhenFree(turns.key(provider, instanceId), { timeoutMs: TURN_WAIT_MS })
      if (!turn.acquired) return turn.result
      return turns.hold(turn.lease, work)
    },
    async read(instanceId) {
      const entry = await appState().get(namespace.key(instanceId))
      return entry ? { ...entry.value, revision: entry.revision } : null
    },
    async busy(instanceId) {
      return (await appState().get(turns.key(provider, instanceId))) !== null
    },
    async write(instanceId, next, replacing) {
      const key = namespace.key(instanceId)
      if (!next.sessionId && next.unreleased.length === 0) {
        if (replacing && !(await appState().consume(key, { revision: replacing.revision })).consumed) throw changed(instanceId)
        return null
      }
      const value = { sessionId: next.sessionId, unreleased: [...next.unreleased] }
      const written = await appState().compareAndSet(key, replacing?.revision ?? null, value)
      if (!written.ok) throw changed(instanceId)
      return { ...value, revision: written.entry.revision }
    },
  }
}

/** What became of a recorded session. `unknown`: it could not be read or reached, so it may still run. */
export type RecordedSessionState<C> = { state: 'running'; connection: C } | { state: 'ended' } | { state: 'unknown' }

/** A provider's sessions, as one launch or stop uses them: its account is already in these. */
export interface SessionBrowser<C> {
  /** How to reach a recorded session, when it still runs. */
  connect(sessionId: string): Promise<RecordedSessionState<C>>
  /**
   * A session for the agent: a new one, or (`found`) a live one the provider
   * found on the agent's profile, which this launch did not open.
   */
  create(): Promise<{ sessionId: string; connection: C; found?: boolean }>
  /** Asks the provider to end a session. Never throws. */
  release(sessionId: string): Promise<ReleaseOutcome>
  /** The agent's live session when no record names one, where the provider can look it up on the agent's profile. */
  findUnrecorded?(): Promise<string | null>
}

/**
 * Releases each session, one at a time as every other release of the agent's
 * browser, and answers those whose release did not get through.
 */
async function releaseEach(turn: LeaseHolding, sessionIds: readonly string[], release: (sessionId: string) => Promise<ReleaseOutcome>): Promise<string[]> {
  const left: string[] = []
  for (const sessionId of new Set(sessionIds)) {
    await turn.confirm()
    if ((await release(sessionId).catch((): ReleaseOutcome => 'failed')) === 'failed') left.push(sessionId)
  }
  return left
}

/** The first write may have landed, or another opener may have adopted the session since. */
async function recoverUnpublishedSession(
  sessions: LiveSessions,
  instanceId: string,
  turn: LeaseHolding,
  sessionId: string,
  release: (id: string) => Promise<ReleaseOutcome>,
): Promise<void> {
  const current = await sessions.read(instanceId)
  if (current?.sessionId === sessionId || current?.unreleased.includes(sessionId)) return

  const left = await releaseEach(turn, [sessionId], release)
  if (left.length === 0) return
  await turn.confirm()
  await sessions.write(instanceId, {
    sessionId: current?.sessionId ?? null,
    unreleased: [...(current?.unreleased ?? []), sessionId],
  }, current)
}

/**
 * The instance's browser, in its turn: the recorded session while it runs,
 * else a new one recorded in its place. A replaced session that may still run
 * stays in the record until its release gets through.
 */
export async function openLiveSession<C>(sessions: LiveSessions, instanceId: string, browser: SessionBrowser<C>): Promise<{ sessionId: string; connection: C; reused: boolean }> {
  const release = (id: string) => browser.release(id)
  const cleanup = (turn: LeaseHolding, sessionId: string) => recoverUnpublishedSession(sessions, instanceId, turn, sessionId, release)
  let retrySessionId: string | undefined
  return sessions.inTurn(instanceId, async (turn) => {
    const recorded = await sessions.read(instanceId)
    const unreleased = [...(recorded?.unreleased ?? [])]
    if (recorded?.sessionId) {
      const found = await browser.connect(recorded.sessionId)
      if (found.state === 'running') return { sessionId: recorded.sessionId, connection: found.connection, reused: true }
      if (found.state === 'unknown') unreleased.push(recorded.sessionId)
    }

    const created = await browser.create()
    const replaced = unreleased.filter((sessionId) => sessionId !== created.sessionId)
    let written: RecordedSession | null
    try {
      await turn.confirm()
      written = await sessions.write(instanceId, { sessionId: created.sessionId, unreleased: replaced }, recorded)
    } catch (error) {
      if (!created.found) {
        // Finish cleanup before a waiting Stop gets the turn. If this turn was
        // lost or AppState is still unavailable, take a fresh one below.
        await cleanup(turn, created.sessionId).catch(() => { retrySessionId = created.sessionId })
      }
      throw error
    }

    if (replaced.length > 0) {
      const left = await releaseEach(turn, replaced, release)
      // The new session is recorded and the launch has it. A record that keeps
      // a session released since only costs the next stop a refused request.
      if (left.length < replaced.length) {
        await turn.confirm()
          .then(() => sessions.write(instanceId, { sessionId: created.sessionId, unreleased: left }, written))
          .catch((error: unknown) => console.error(`[LiveSession] Could not record the released sessions of ${instanceId}:`, error))
      }
    }
    return { sessionId: created.sessionId, connection: created.connection, reused: false }
  }).catch(async (error: unknown) => {
    const sessionId = retrySessionId
    if (sessionId !== undefined) {
      await withRetry(() => sessions.inTurn(instanceId, (turn) => cleanup(turn, sessionId))).catch((cleanupError: unknown) => {
        console.error(`[LiveSession] Could not release or record session ${sessionId} for ${instanceId}:`, cleanupError)
      })
    }
    throw error
  })
}

/**
 * Ends the instance's browser, in its turn: the recorded session (or, with
 * none, the one `findUnrecorded` finds on the agent's profile) and every
 * unreleased one. A session whose release did not get through stays recorded
 * for the next stop. With `only`, nothing is ended unless the record names
 * that session: a process letting go of what it opened leaves alone a browser
 * the agent got since.
 */
export async function closeLiveSession(sessions: LiveSessions, instanceId: string, browser: Pick<SessionBrowser<unknown>, 'release' | 'findUnrecorded'>, only?: string): Promise<void> {
  await sessions.inTurn(instanceId, async (turn) => {
    // A transient read can be retried before any provider request, in the same turn.
    const recorded = await withRetry(() => sessions.read(instanceId), 2, 50)
    if (only !== undefined && recorded?.sessionId !== only) return
    const current = recorded?.sessionId ?? (only === undefined && browser.findUnrecorded ? await browser.findUnrecorded() : null)
    const releasing = [...(current ? [current] : []), ...(recorded?.unreleased ?? [])]
    if (releasing.length === 0) return

    const left = await releaseEach(turn, releasing, (sessionId) => browser.release(sessionId))
    await turn.confirm()
    await sessions.write(instanceId, { sessionId: current && left.includes(current) ? current : null, unreleased: left.filter((sessionId) => sessionId !== current) }, recorded)
  })
}
