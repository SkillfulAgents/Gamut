/**
 * What a session is told when its browser closed without the agent closing it
 * (server.ts handleBrowserLoss): a provider ended it, its process exited (the
 * container's Chrome crashed, or the user quit Chrome on their computer), it
 * stopped answering, or no page was left in it. The message is added to the
 * session's transcript without starting a turn, and the agent reads it with
 * its next one, or with the result of the call that found the browser gone.
 * It says only what was seen and which tabs the session had. Whether, when
 * and what to open again is the agent's decision.
 */
import type { WatchedPage } from './browser-watch'
import { SYSTEM_MESSAGE_PREFIX } from './system-message'

/**
 * What was seen:
 * - `ended`: a cloud provider said its session ended;
 * - `exited`: the browser's process is gone (the container's Chrome: its
 *   endpoint on this machine refuses; Chrome on the host: the host says so);
 * - `unreachable`: a browser elsewhere answered nobody for the whole check;
 * - `no-pages`: no page was left open in it (Chrome on macOS outlives its last window).
 */
export type BrowserLossCause = 'ended' | 'exited' | 'unreachable' | 'no-pages'

/** At most this many tabs are listed; the rest are counted. */
export const MAX_LISTED_TABS = 20

/** A longer URL is cut here, since a data: URL can run to megabytes. */
export const MAX_URL_LENGTH = 300

/** A page with nothing on it: one Chrome opened blank, or one whose first navigation had not committed. */
function isEmptyPage(url: string): boolean {
  return url === '' || url === 'about:blank' || url.startsWith('chrome://newtab') || url.startsWith('chrome://new-tab-page')
}

/**
 * A session's tabs in the browser.
 * - If it was the only session on the browser, every page is its own.
 * - Otherwise its tabs are the ones it opened (`BrowserSession.opened`), the same ones a live browser closes when that session lets go of it.
 * Empty pages are left out either way.
 */
export function tabsOfSession(pages: readonly WatchedPage[], opened: ReadonlySet<string>, onlySession: boolean): WatchedPage[] {
  return pages.filter(page => !isEmptyPage(page.url) && (onlySession || opened.has(page.targetId)))
}

function clip(url: string): string {
  return url.length > MAX_URL_LENGTH ? `${url.slice(0, MAX_URL_LENGTH)}…` : url
}

/**
 * The message for a session: what was seen and when (`at`: when the watch's
 * connection dropped, or when no page was found), then the session's tabs at
 * their last URLs.
 */
export function browserLossMessage(cause: BrowserLossCause, at: number, tabs: readonly WatchedPage[]): string {
  const when = new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const what = {
    ended: `The browser closed at ${when}: the browser provider ended its session.`,
    exited: `The browser closed at ${when}: its process exited.`,
    unreachable: `The browser stopped answering at ${when} and was closed.`,
    'no-pages': `The browser was closed at ${when}: no page was left open in it.`,
  }[cause]
  const listed = tabs.slice(0, MAX_LISTED_TABS).map(tab => `- ${clip(tab.url)}`)
  const more = tabs.length - listed.length
  const list = tabs.length > 0
    ? ["This session's tabs in it, at their last URLs:", ...listed, ...(more > 0 ? [`- and ${more} more`] : [])].join('\n')
    : cause === 'no-pages' ? null : 'This session had no pages open in it.'
  return [`${SYSTEM_MESSAGE_PREFIX}${what}`, ...(list ? [list] : []), 'Its pages, and refs from earlier snapshots, are gone. browser_open starts a new browser.'].join('\n')
}
