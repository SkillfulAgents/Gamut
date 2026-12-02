import { agents } from '@shared/lib/agent-actor'
import { background } from '@shared/lib/background'
import type { ApiAgentWidget } from '@shared/lib/widgets/widget-schema'
import type { WidgetRefreshOutcome, WidgetRefreshReason, WidgetRefreshRequest } from '@shared/lib/widgets/agent-widget-refreshes'
import { listWidgetsFromFilesystem } from './widget-service'

/**
 * Host-side orchestration of widget refreshes.
 *
 * A refresh always runs INSIDE the agent container (the script needs the
 * agent's tooling and credentials, and must not run on the host). This
 * service decides when to ask for one; the agent's actor runs it and keeps
 * the renderer informed (`actor.widgets`, widget-refresh-run.ts):
 *
 *   - on demand: Agent Home mounts → refreshStale(agent, { wake: true })
 *     (never on app launch — that would wake every container at once)
 *   - after a run: any session of the agent settles → every stale widget and
 *     every widget that opted in with refreshOnTurnEnd re-runs, debounced,
 *     only if the container is still up (it is — the turn just ended there)
 *   - explicit: the user taps refresh on a card
 *
 * There is no timer. A widget nobody looks at is never refreshed.
 *
 * What it remembers between calls (which widgets are refreshing, when each
 * last refreshed, the stale-sweep throttle, the post-run debounce) is the
 * agent's, kept by its actor (`actor.widgets`).
 */

// Agent Home can mount many times a minute (tab switches, back/forward);
// a stale sweep that just ran is not repeated inside this window.
const STALE_SWEEP_THROTTLE_MS = 30_000
// Several sessions can settle within a moment of each other.
const POST_RUN_DEBOUNCE_MS = 3_000
// An opted-in (refreshOnTurnEnd) widget refreshed this recently is left alone
// by the post-run sweep — an automation firing every minute must not
// re-render it each time.
const POST_RUN_MIN_INTERVAL_MS = 60_000

export type RefreshReason = WidgetRefreshReason

export type RefreshOutcome = WidgetRefreshOutcome

/** A filesystem listing of widgets, each flagged when it is one of `refreshing`. */
export function withRefreshingFlags(widgets: ApiAgentWidget[], refreshing: string[]): ApiAgentWidget[] {
  const inFlight = new Set(refreshing)
  return widgets.map((w) => ({ ...w, refreshing: inFlight.has(w.slug) }))
}

class WidgetRefreshService {
  private armed = false
  /** Bumped by `stop`: a post-run sweep scheduled before it does not run. */
  private generation = 0

  /**
   * Arm the after-run trigger. Idempotent; called once at route registration.
   * The host calls `afterSessionSettled` when an actor says a session went
   * idle (host/local-host-port.ts), so nothing on the session path has to
   * know widgets exist, and the sweep never waits on a feed hint.
   */
  start(): void {
    this.armed = true
  }

  stop(): void {
    this.armed = false
    this.generation++
  }

  /** A session of the agent settled: run the after-run sweep, once armed. */
  afterSessionSettled(agentSlug: string): void {
    if (this.armed) this.schedulePostRun(agentSlug)
  }

  async isRefreshing(agentSlug: string, widgetSlug: string): Promise<boolean> {
    return (await this.refreshingSlugs(agentSlug)).includes(widgetSlug)
  }

  async refreshingSlugs(agentSlug: string): Promise<string[]> {
    return (await agents.require(agentSlug)).widgets.refreshing()
  }

  /** Attach live `refreshing` flags to a filesystem listing. */
  async decorate(agentSlug: string, widgets: ApiAgentWidget[]): Promise<ApiAgentWidget[]> {
    return withRefreshingFlags(widgets, await this.refreshingSlugs(agentSlug))
  }

  /**
   * Refresh one widget. Single-flight per widget: a call while a refresh of
   * the widget is in flight gets that refresh's outcome. With `wake: false`
   * a sleeping container is left asleep and the call reports `skipped`.
   */
  async refreshWidget(agentSlug: string, widgetSlug: string, request: WidgetRefreshRequest): Promise<RefreshOutcome> {
    return (await agents.require(agentSlug)).widgets.refresh(widgetSlug, request)
  }

  /**
   * Begin a refresh unless one of the widget is in flight, for a sweep that
   * does not wait on it. Resolves once it is in flight (so a listing read next
   * sees it), not when it ends.
   */
  private async startRefresh(agentSlug: string, widgetSlug: string, request: WidgetRefreshRequest): Promise<void> {
    return (await agents.require(agentSlug)).widgets.startRefresh(widgetSlug, request)
  }

  /**
   * Kick off refreshes for every stale widget of an agent and return the
   * slugs now in flight (including ones already running). Fire-and-forget:
   * completion arrives as widget_snapshot_ready / widget_refresh_failed.
   */
  async refreshStale(
    agentSlug: string,
    opts: { wake: boolean; force?: boolean },
  ): Promise<{ refreshing: string[] }> {
    const claimed = await (await agents.require(agentSlug)).widgets.claimStaleSweep(opts.force ? 0 : STALE_SWEEP_THROTTLE_MS)
    if (!claimed) {
      return { refreshing: await this.refreshingSlugs(agentSlug) }
    }

    const widgets = await listWidgetsFromFilesystem(agentSlug)
    const stale = widgets.filter((w) => w.isStale)
    for (const widget of stale) {
      await this.startRefresh(agentSlug, widget.slug, { wake: opts.wake, reason: 'stale' })
    }
    return { refreshing: await this.refreshingSlugs(agentSlug) }
  }

  /**
   * After a run: every widget that is stale (the run rewrote its widget.html,
   * or validUntil has passed) is refreshed, and every widget that opted in
   * with `refreshOnTurnEnd` is refreshed whether stale or not — its data is
   * the kind the agent changes in conversation. Never wakes a container.
   */
  schedulePostRun(agentSlug: string): void {
    // Debounced through the agent: every run that ends takes a stamp, and only
    // the sweep for the newest one runs.
    const generation = this.generation
    const sweep = async () => {
      const widgets = (await agents.require(agentSlug)).widgets
      const [stamp] = await Promise.all([
        widgets.notePostRun(),
        new Promise<void>((resolve) => setTimeout(resolve, POST_RUN_DEBOUNCE_MS).unref?.()),
      ])
      if (generation !== this.generation || !(await widgets.isLatestPostRun(stamp))) return
      await this.runPostRun(agentSlug)
    }
    background(sweep().catch((error) => {
      console.warn(`[WidgetRefresh] post-run sweep for ${agentSlug} failed:`, error)
    }), { name: 'widget-refresh.post-run-sweep' })
  }

  async runPostRun(agentSlug: string): Promise<string[]> {
    const actor = await agents.require(agentSlug)
    if ((await actor.container.status()).status !== 'running') return []
    const widgets = await listWidgetsFromFilesystem(agentSlug)
    const refreshedAt = await actor.widgets.refreshedAt()
    const now = Date.now()
    const picked = widgets.filter((w) => {
      if (w.isStale) return true
      if (!w.refreshOnTurnEnd || !(w.hasScript || w.hasHtml)) return false
      // An automation firing every minute must not re-render an opted-in
      // widget each time; a fresh one is left alone inside this window.
      return now - (refreshedAt[w.slug] ?? 0) >= POST_RUN_MIN_INTERVAL_MS
    })
    for (const widget of picked) {
      await this.startRefresh(agentSlug, widget.slug, { wake: false, reason: 'after-run' })
    }
    return picked.map((w) => w.slug)
  }

  /** Test seam: the per-agent memory is the actor's, released by evicting the agent. */
  resetForTests(): void {
    this.stop()
  }
}

export const widgetRefreshService = new WidgetRefreshService()
