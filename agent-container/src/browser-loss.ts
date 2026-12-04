/**
 * What a session is told when the agent's browser went away by itself
 * (browser-watch.ts saw it go, and server.ts closed it the way it closes a
 * browser the user closed). The message is added to the session's transcript
 * without starting a turn, and the agent reads it with its next one. It says
 * only what was seen and which tabs the session had. Whether, when and what to
 * open again is the agent's decision.
 */
import type { WatchedPage } from './browser-watch'
import { SYSTEM_MESSAGE_PREFIX } from './system-message'

/**
 * What was seen:
 * - `ended`: the provider said its session ended;
 * - `exited`: the container's own Chrome is gone (its endpoint on this machine refuses);
 * - `unreachable`: the browser answered nobody for the whole check.
 */
export type BrowserLossCause = 'ended' | 'exited' | 'unreachable'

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
 * connection dropped), then the session's tabs at their last URLs.
 */
export function browserLossMessage(cause: BrowserLossCause, at: number, tabs: readonly WatchedPage[]): string {
  const when = new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const what = cause === 'unreachable'
    ? `The browser stopped answering at ${when} and was closed.`
    : `The browser closed by itself at ${when}: ${cause === 'ended' ? 'the browser provider ended its session' : 'its process exited'}.`
  const listed = tabs.slice(0, MAX_LISTED_TABS).map(tab => `- ${clip(tab.url)}`)
  const more = tabs.length - listed.length
  const list = tabs.length === 0
    ? 'This session had no pages open in it.'
    : ["This session's tabs in it, at their last URLs:", ...listed, ...(more > 0 ? [`- and ${more} more`] : [])].join('\n')
  return `${SYSTEM_MESSAGE_PREFIX}${what}\n${list}\nIts pages, and refs from earlier snapshots, are gone. browser_open starts a new browser.`
}
