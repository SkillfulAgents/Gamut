import type { ApiTarget } from '@shared/lib/api-target'
import { PassTask, taskManager, type Service } from '@shared/lib/background-work'
import { fetchLiveActivityAgents } from './live-activity-agents'
import type { LiveActivityBridge } from './live-activity-bridge'
import { liveActivityAttributes } from './live-activity-links'
import { FollowedResults } from './live-activity-results'
import { buildLiveActivityState, type LiveActivityAgentInput } from './live-activity-state'

/**
 * How often the panel is brought up to date while it is in the menu bar: session
 * names announce nothing, nor do the cloud workspace's unread results. Longer
 * than RESULT_GRACE_MS, so the poll after an agent finished settles whether it
 * left a result.
 */
export const SHOWN_POLL_MS = 15_000
/** How soon a refresh that failed, or a start macOS refused, is tried again when nothing asks sooner. */
export const RETRY_MS = 60_000
/** Events come in bursts (a session goes active, its agent's status follows); one refresh covers a burst. */
export const DEBOUNCE_MS = 250
/** Quitting doesn't wait on ActivityKit for longer than this. */
export const END_ON_QUIT_TIMEOUT_MS = 2_000

const POLL_JOB = 'live-activity.poll'
const DEBOUNCED_REFRESH_JOB = 'live-activity.debounced-refresh'

export interface LiveActivitySyncDeps {
  bridge: LiveActivityBridge
  /**
   * Which Superagent the app is driving and the base URL that reaches it (in
   * cloud mode the keyed proxy prefix). Asked on every refresh.
   */
  activeTarget(): Promise<{ target: ApiTarget; baseUrl: string }>
  /** Calls back whenever an agent starts or stops working or waiting (`agentStatusSource`). */
  onAgentStatusChange(listener: () => void): () => void
  /** The deep-link scheme the rows and buttons open. */
  scheme: string
  fetch?: typeof fetch
}

/**
 * Keeps the app's one Live Activity in line with its agents: starts it when one
 * works or waits for the person, updates it, and ends it when none does and the
 * results that came in meanwhile are read, and on quit. See docs/live-activity.md.
 *
 * With nothing in the menu bar it asks the API nothing: the agent list the tray
 * is drawn from says when an agent starts. While the activity is up it polls.
 *
 * Never throws: every failure is logged, and the next refresh tries again.
 */
export class LiveActivitySync implements Service {
  readonly id = 'live-activity'
  /**
   * The state on screen, as JSON; null when there is no activity. Undefined
   * when that isn't known: before the first refresh (a crash may have left one
   * up), and after a command the bridge could not carry out.
   */
  private shown: string | null | undefined = undefined
  /** macOS refused a start for want of a visible window. */
  private waitingForWindow = false
  /** The last refresh did not get through, so what is on screen may be out of date. */
  private failed = false
  /** Development only: fixed agents in place of the real ones. */
  private fixture: LiveActivityAgentInput[] | null = null
  private readonly results = new FollowedResults()
  private lastTarget: ApiTarget | null = null
  /** Counts target switches, so an answer about the previous Superagent is not shown. */
  private targetGeneration = 0
  private running: Promise<void> | null = null
  private again = false
  private started = false
  private ending: Promise<void> | null = null
  private unsubscribe: (() => void) | null = null
  private readonly refreshTask = new PassTask('live-activity.refresh', () => this.refresh())
  readonly tasks = [this.refreshTask]

  constructor(private readonly deps: LiveActivitySyncDeps) {}

  start(): void {
    if (this.started || this.ending) return
    this.started = true
    this.unsubscribe = this.deps.onAgentStatusChange(() => this.requestRefresh())
    this.requestRefresh()
  }

  /** Ends the activity: it would otherwise stay in the menu bar after the app is gone. Safe to repeat. */
  stop(): Promise<void> {
    this.ending ??= this.end()
    return this.ending
  }

  /** Something the activity shows may have changed: refresh soon, once per burst. */
  requestRefresh(delayMs = DEBOUNCE_MS): void {
    if (!this.started || this.ending) return
    // Each request replaces the last, so a burst ends in one refresh.
    void taskManager().at(Date.now() + delayMs, DEBOUNCED_REFRESH_JOB, this.refreshTask.spec)
  }

  /** An event on this computer's notification stream, which says nothing about the cloud workspace. */
  localAgentsChanged(): void {
    if (this.lastTarget !== 'cloud') this.requestRefresh()
  }

  /**
   * The same stream says a result became unread or was read. Only what is on
   * screen can change by it, so with nothing there it asks nothing.
   */
  localResultsChanged(): void {
    if (this.shown) this.localAgentsChanged()
  }

  /** The same stream says a session's result was written. */
  localResultWritten(sessionId: string): void {
    this.results.written(sessionId)
  }

  /**
   * The person opened a session from outside the window: a row of the panel, or
   * a notification. Its result leaves at once, not when the window has marked it
   * read, and in the cloud workspace not at the next poll.
   */
  sessionOpened(sessionId: string): void {
    if (!this.shown) return
    this.results.opened(sessionId, Date.now())
    this.requestRefresh(0)
  }

  /** The app now drives the other Superagent. */
  targetSwitched(): void {
    this.targetGeneration++
    this.results.clear()
    this.requestRefresh()
  }

  /** A window of the app showed or gained focus, which lets macOS start an activity. */
  windowAvailable(): void {
    if (this.waitingForWindow) this.requestRefresh()
  }

  /** Development only: shows these agents; null returns to the real ones. */
  showFixture(agents: LiveActivityAgentInput[] | null): void {
    this.fixture = agents
    this.requestRefresh()
  }

  /** One refresh. A call during one is folded into a single follow-up. */
  private refresh(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      do {
        this.again = false
        try {
          await this.refreshOnce()
          this.failed = false
        } catch (error) {
          this.failed = true
          console.error('[LiveActivity] Refresh failed:', error)
        }
      } while (this.again && !this.ending)
      this.running = null
      this.schedulePoll()
    })()
    return this.running
  }

  private schedulePoll(): void {
    if (this.ending) return
    if (this.shown === null && !this.waitingForWindow && !this.failed) {
      void taskManager().cancel(POLL_JOB)
      return
    }
    void taskManager().at(Date.now() + (this.shown ? SHOWN_POLL_MS : RETRY_MS), POLL_JOB, this.refreshTask.spec)
  }

  private async refreshOnce(): Promise<void> {
    const generation = this.targetGeneration
    const { target, baseUrl } = await this.deps.activeTarget()
    if (generation === this.targetGeneration) this.lastTarget = target
    const { fixture } = this
    const listed = fixture ? [] : await fetchLiveActivityAgents(baseUrl, this.results.agentSlugs(), this.deps.fetch)
    // Quitting ends the activity, and a start after that would outlive the app.
    // A switch asked for a refresh of its own.
    if (this.ending || generation !== this.targetGeneration) return

    const agents = fixture ?? this.results.update(listed, Date.now(), this.shown !== null)
    const state = buildLiveActivityState(agents, this.deps.scheme)
    const next = state && JSON.stringify(state)
    if (next === this.shown && !this.waitingForWindow) return

    const reply = await this.deps.bridge.apply({ op: 'sync', attributes: liveActivityAttributes(this.deps.scheme), state })
    // A refused start leaves nothing on screen, and the bridge says so. Any other
    // error leaves whatever was there.
    this.shown = reply.ok ? next : reply.count === 0 ? null : undefined
    this.waitingForWindow = !reply.ok && reply.error === 'visibility'
    if (!reply.ok && !this.waitingForWindow) {
      console.warn('[LiveActivity] The activity could not be shown:', reply.error)
    }
  }

  private async end(): Promise<void> {
    this.unsubscribe?.()
    void taskManager().cancel(POLL_JOB)
    void taskManager().cancel(DEBOUNCED_REFRESH_JOB)
    if (!this.started) return
    // Sent whatever is thought to be on screen: a start may be in flight, and
    // the bridge runs one call at a time, so this one lands after it.
    const end = this.deps.bridge.apply({ op: 'sync', attributes: liveActivityAttributes(this.deps.scheme), state: null })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      end.catch((error: unknown) => console.error('[LiveActivity] Could not end the activity:', error)),
      new Promise((resolve) => { timer = setTimeout(resolve, END_ON_QUIT_TIMEOUT_MS) }),
    ])
    clearTimeout(timer)
  }
}
