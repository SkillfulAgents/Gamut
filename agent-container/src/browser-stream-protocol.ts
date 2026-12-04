/** Browser stream types live in the container so its standalone image can build them. */
export interface BrowserTabInfo {
  targetId: string;
  index: number;
  url: string;
  title: string;
  faviconUrl?: string;
  /** The agent's active tab, which can differ from the viewer's selection. */
  active: boolean;
}

export type BrowserNavigateAction = 'back' | 'forward' | 'reload';

export interface BrowserHistoryState {
  canGoBack: boolean;
  canGoForward: boolean;
  url: string;
}

export interface BrowserHistoryMessage extends BrowserHistoryState {
  type: 'history_state';
  /** Optional while older container images are still in use. */
  targetId?: string;
}

export interface BrowserTabListMessage {
  type: 'tab_list';
  tabs: BrowserTabInfo[];
  activeTargetId: string;
}

export interface BrowserNavigateCommand {
  type: 'navigate';
  action: BrowserNavigateAction;
}

/** The viewer's canvas width in device pixels; frames are never streamed wider than this. */
export interface BrowserViewportCommand {
  type: 'viewport';
  width: number;
}

/**
 * A browser that went away by itself (browser-watch.ts), as the user is told
 * of it: on the viewer's socket (`browser_lost`), on the session's stream
 * (`browser_active` with `lost`), and in /browser/status.
 */
export interface BrowserLostSummary {
  /** `ended`: the provider said its session ended; `exited`: the container's own Chrome is gone; `unreachable`: it stopped answering. */
  cause: 'ended' | 'exited' | 'unreachable';
  /** When it was seen to go (ISO 8601). */
  lostAt: string;
  /** The pages a restore opens again. */
  tabs: number;
}

export interface BrowserLostMessage {
  type: 'browser_lost';
  lost: BrowserLostSummary;
}
