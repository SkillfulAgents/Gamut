import { randomBytes } from 'crypto'
import type { BrowserRuntimeLocation } from './browser-location'
import type { WatchedPage } from './browser-watch'
import { UrlTracker } from './browser-digest'
import type { CaptureState } from './traffic-capture'
import { TreeBaselines } from './tree-diff'

/**
 * The agent's browser: one Chrome, which every session of the agent can use at
 * the same time. Its tabs, cookies and logins are the agent's. Each session
 * that opened it drives an agent-browser instance of its own, pinned to the tab
 * that session is on (BrowserSession).
 */
export interface BrowserState {
  active: boolean;
  /** The endpoint every session's instance attaches to: the container Chrome's, or the host's. */
  cdpUrl: string | null;
  location: BrowserRuntimeLocation | null;
}

/** One session's use of the browser: its agent-browser instance, and what the browser tools keep between its calls. */
export class BrowserSession {
  readonly trees = new TreeBaselines()
  readonly urls = new UrlTracker()
  capture: CaptureState | null = null
  /** The tabs (CDP target ids) this session opened: its first tab, `tab new`, and the pages its tabs opened. */
  readonly opened = new Set<string>()
  /** The browser's tabs when this session last looked: a tab not among them is new. */
  seenTabs = new Set<string>()
  /** The tab (CDP target id) its instance was on when last asked: where a restore puts it back. */
  currentTab: string | null = null
  /** Its tabs as last counted (session-tabs.ts ownTabCount), for tab-limit warnings. */
  tabCount = 1
  /** The ids the session had before (renameBrowserSession): what was keyed to it then is still its own. */
  readonly formerIds = new Set<string>()

  /** Every id the session has had, the current one first. */
  ids(): string[] {
    return [this.sessionId, ...this.formerIds]
  }

  constructor(
    /** The session using it. Changes when the session adopts a new id (renameBrowserSession). */
    public sessionId: string,
    /**
     * The instance's `--session` name, fixed for its life. Unique across
     * container restarts too: agent-browser keeps a session's tab binding on
     * disk, and a reused name would start out bound to a tab of an old Chrome.
     */
    readonly key: string = `s-${sessionId.slice(0, 8)}-${randomBytes(3).toString('hex')}`,
  ) {}
}

const initialState: BrowserState = { active: false, cdpUrl: null, location: null };

let browserState: BrowserState = { ...initialState };
const sessions = new Map<string, BrowserSession>();
let onReleased: ((session: BrowserSession, last: boolean) => void) | null = null;

export function getBrowserState(): Readonly<BrowserState> {
  return browserState;
}

/** Set the agent's browser. An inactive one has no sessions. */
export function setBrowserState(state: BrowserState): void {
  browserState = state;
  if (!state.active) sessions.clear();
}

/** No browser, and none lost: the state a container starts with. */
export function resetBrowserState(): void {
  setBrowserState({ ...initialState });
  lostBrowser = null;
  lossCheck = null;
  restoreNotices.length = 0;
}

/**
 * The session's use of the browser, or null when it has not opened it (or
 * there is none). By any id it has had: what was keyed to an id before a
 * rename (a request it made, a release for it) still finds it.
 */
export function browserSessionOf(sessionId: string): BrowserSession | null {
  if (!browserState.active) return null;
  return sessions.get(sessionId) ?? browserSessions().find(s => s.formerIds.has(sessionId)) ?? null;
}

/** Every session using the browser now. */
export function browserSessions(): BrowserSession[] {
  return [...sessions.values()];
}

/** The session starts using the active browser. */
export function attachBrowserSession(sessionId: string): BrowserSession {
  const session = new BrowserSession(sessionId);
  sessions.set(sessionId, session);
  return session;
}

/** The session stops using the browser (its instance is closed by the caller). */
export function detachBrowserSession(session: BrowserSession): void {
  if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId);
}

/** What the server does with a released session's instance and tabs; `last` when no other session uses the browser. */
export function onBrowserSessionReleased(handler: (session: BrowserSession, last: boolean) => void): void {
  onReleased = handler;
}

/**
 * The session is over (deleted, evicted while idle, an automated turn done):
 * it stops using the browser. The browser and the other sessions' tabs stay.
 * The last session leaves the browser inactive but running, where it is: the
 * agent's next session launches it again there.
 * Returns false when the session was not using it.
 */
export function releaseBrowserSession(sessionId: string): boolean {
  const session = browserSessionOf(sessionId);
  if (!session) {
    forgetLostSession(sessionId);
    return false;
  }
  sessions.delete(session.sessionId);
  const last = sessions.size === 0;
  if (last) browserState = { ...browserState, active: false };
  onReleased?.(session, last);
  return true;
}

/**
 * Re-key a session's use of the browser when the session adopts a new
 * canonical id. A ClaudeCodeProcess's sessionId changes whenever its SDK query
 * (re)starts (model/effort change, MCP approval restart) — without this, the
 * session's next browser call would find no browser of its own.
 *
 * Returns true if it was re-keyed, false if oldId was not using the browser.
 */
export function renameBrowserSession(oldId: string, newId: string): boolean {
  const lostSession = lostSessionOf(oldId);
  if (lostSession && !lostSession.ids.includes(newId)) lostSession.ids.unshift(newId);
  const session = sessions.get(oldId);
  if (!browserState.active || !session) return false;
  sessions.delete(oldId);
  session.formerIds.add(oldId);
  session.sessionId = newId;
  sessions.set(newId, session);
  return true;
}

// ── A browser that went away by itself ─────────────────────────────────────
// What it was (browser-watch.ts saw it go, browser-restore.ts brings it back):
// kept while the browser is inactive, until a restore, a close, or the end of
// every session that used it.

/** A session that was using a lost browser. */
export interface LostSession {
  /** Every id it has had, its current one first. */
  ids: string[];
  /** The tabs it opened, by their target ids in the lost browser. */
  opened: string[];
  /** The tab it was on, by its target id in the lost browser. */
  current: string | null;
}

/** The agent's browser as it was when it went away by itself. */
export interface LostBrowser {
  location: BrowserRuntimeLocation;
  lostAt: number;
  /**
   * What was seen: the provider said its session ended, the container's own
   * Chrome is gone (its endpoint on this machine refuses), or the browser
   * stopped answering.
   */
  cause: 'ended' | 'exited' | 'unreachable';
  /** Its pages, in the order they opened. */
  pages: WatchedPage[];
  /** The sessions that were using it. */
  sessions: LostSession[];
}

let lostBrowser: LostBrowser | null = null;
let lossCheck: Promise<void> | null = null;
/**
 * A restored session's notice, written when its next call takes it: the time
 * it gives is then the call's own, however long after the restore it comes.
 */
export type RestoreNotice = (now: number) => string;
const restoreNotices: Array<{ ids: string[]; notice: RestoreNotice }> = [];

export function getLostBrowser(): LostBrowser | null {
  return lostBrowser;
}

export function setLostBrowser(lost: LostBrowser | null): void {
  lostBrowser = lost;
}

/** The session's part of the lost browser, by any id it has had; null when it was not using it. */
export function lostSessionOf(sessionId: string): LostSession | null {
  return lostBrowser?.sessions.find(s => s.ids.includes(sessionId)) ?? null;
}

/**
 * The session is over, or closed its browser, while the browser was lost:
 * there is no one to bring its tabs back for. As a live browser closes the tabs
 * a session opened when another session still uses it, its pages are left out
 * then; the last session's stay, as a live browser stays open after the last
 * session lets go of it. Returns whether any session is left.
 */
export function forgetLostSession(sessionId: string): boolean {
  const lost = lostBrowser;
  const session = lostSessionOf(sessionId);
  if (!lost || !session) return (lost?.sessions.length ?? 0) > 0;
  lost.sessions = lost.sessions.filter(s => s !== session);
  if (lost.sessions.length > 0) {
    const kept = new Set(lost.sessions.flatMap(s => (s.current ? [s.current] : [])));
    const closing = new Set(session.opened.filter(id => !kept.has(id)));
    lost.pages = lost.pages.filter(page => !closing.has(page.targetId));
  }
  return lost.sessions.length > 0;
}

/** A check under way of whether the browser is lost (its watch's connection dropped). */
export function browserLossCheck(): Promise<void> | null {
  return lossCheck;
}

export function setBrowserLossCheck(check: Promise<void>): void {
  lossCheck = check;
  void check.finally(() => {
    if (lossCheck === check) lossCheck = null;
  });
}

/** Whether the session's next browser call has to wait for, or bring back, a browser that went away. */
export function browserRestorePendingFor(sessionId: string): boolean {
  return (lossCheck !== null && browserSessionOf(sessionId) !== null) || lostSessionOf(sessionId) !== null;
}

/** What each restored session's next browser call says first. */
export function noteBrowserRestored(ids: string[], notice: RestoreNotice): void {
  dropRestoreNotice(ids);
  restoreNotices.push({ ids, notice });
}

/** The notice a restore left for the session, once. */
export function takeBrowserRestoreNotice(sessionId: string, now = Date.now()): string | null {
  const index = restoreNotices.findIndex(entry => entry.ids.includes(sessionId));
  if (index < 0) return null;
  return restoreNotices.splice(index, 1)[0].notice(now);
}

function dropRestoreNotice(ids: string[]): void {
  for (let i = restoreNotices.length - 1; i >= 0; i--) {
    if (restoreNotices[i].ids.some(id => ids.includes(id))) restoreNotices.splice(i, 1);
  }
}
