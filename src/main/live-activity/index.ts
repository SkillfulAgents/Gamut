import path from 'path'
import { app, BrowserWindow } from 'electron'
import { serviceHost } from '@shared/lib/background-work'
import { showsMenuBarLiveActivity } from '@shared/lib/facts/capabilities'
import { agentStatusSource } from '../agent-status-source'
import { desktopClientFacts } from '../facts'
import { loadLiveActivityBridge } from './live-activity-bridge'
import { liveActivityFixture } from './live-activity-fixtures'
import { LiveActivitySync, type LiveActivitySyncDeps } from './live-activity-sync'

export { parseLiveActivityLink } from './live-activity-links'

/**
 * The menu bar Live Activity (macOS 27.3+): one pill for the agents that are
 * working or waiting for the person, and a panel listing them. This is its
 * wiring for `main/index.ts`; see docs/live-activity.md.
 */

let sync: LiveActivitySync | null = null
let stopped = false

/** Built by scripts/build-live-activity.sh into build/, shipped as an extra resource. */
function bridgeDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'live-activity')
    : path.join(app.getAppPath(), 'build', 'live-activity')
}

/** Start showing it, where the Mac can. Call once the window and the API are up. */
export async function startLiveActivity(options: Pick<LiveActivitySyncDeps, 'activeTarget' | 'scheme'>): Promise<void> {
  if (sync || !showsMenuBarLiveActivity(desktopClientFacts())) return
  const bridge = await loadLiveActivityBridge(bridgeDir())
  if (!bridge || !(await bridge.apply({ op: 'status' })).available || stopped) return

  sync = new LiveActivitySync({
    ...options,
    bridge,
    onAgentStatusChange: (listener) => agentStatusSource.subscribe(listener),
  })
  // macOS starts an activity only for an app with a visible window (focused or
  // not) or in front, so any of these may let a refused start through.
  const windowAvailable = () => sync?.windowAvailable()
  const watch = (window: BrowserWindow) => window.on('show', windowAvailable)
  app.on('browser-window-created', (_event, window) => watch(window))
  BrowserWindow.getAllWindows().forEach(watch)
  app.on('browser-window-focus', windowAvailable)
  app.on('did-become-active', windowAvailable)

  // Registered here rather than with the other services: like Spotlight, this
  // is a desktop feature that starts once the window and the API are up.
  serviceHost().register(sync)
  await serviceHost().startService(sync.id)
}

/** This computer's notification stream says an agent's activity may have moved. */
export function liveActivityAgentsChanged(): void {
  sync?.localAgentsChanged()
}

/** This computer's notification stream says a result became unread or was read. */
export function liveActivityResultsChanged(): void {
  sync?.localResultsChanged()
}

/** This computer's notification stream says a session's result was written. */
export function liveActivityResultWritten(sessionId: string): void {
  sync?.localResultWritten(sessionId)
}

/** The person opened a session from the panel or a notification: its result leaves the panel at once. */
export function liveActivitySessionOpened(sessionId: string): void {
  sync?.sessionOpened(sessionId)
}

/** The app now drives the other Superagent: show its agents, not the previous one's. */
export function liveActivityTargetSwitched(): void {
  sync?.targetSwitched()
}

/** Takes the activity out of the menu bar, on quit. */
export async function stopLiveActivity(): Promise<void> {
  stopped = true
  await sync?.stop()
}

/** Development only: shows a fixed state (`off` returns to the real agents). */
export function showLiveActivityFixture(name: string): void {
  if (app.isPackaged) return
  sync?.showFixture(name === 'off' ? null : liveActivityFixture(name))
}
