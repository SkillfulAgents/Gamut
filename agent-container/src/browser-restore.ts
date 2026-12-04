/**
 * Bringing back a browser that went away by itself (browser-watch.ts saw it
 * go): the same tabs at their last URLs, and each session that was using it
 * back on its own tab.
 *
 * A restore launches the browser where it was. For a cloud browser that is a
 * launch through the host, which reuses the provider's session while it still
 * runs: a browser that only stopped answering comes back with its pages as
 * they were, and those are kept rather than opened twice. Whatever is gone is
 * opened again as a fresh page load, so what was typed into a page, its scroll
 * position and the refs of earlier snapshots do not come back with it.
 *
 * Here: which pages to keep, which to open, and where each session goes; and
 * what the restored sessions are told. server.ts does the launching.
 */
import type { LostBrowser, LostSession } from './browser-state'
import type { WatchedPage } from './browser-watch'

/** A page target in the browser as it is now. */
export interface OpenPage {
  id: string
  url: string
}

/** Where a restored session's tab is. */
export type RestoredTab =
  /** A page that is still open: the session switches to it. */
  | { kept: string }
  /** A page that is gone: the session's own tab opens it again. */
  | { reopen: string }
  /** It was on no page worth opening (a blank one, or none we know of): it keeps the blank tab it attaches on. */
  | null

export interface RestorePlan {
  /** Pages of the lost browser still open, by their id then → their id now. */
  kept: Map<string, string>
  /** Pages to open again in tabs of their own: neither still open nor a session's tab. */
  reopen: WatchedPage[]
  sessions: Array<{ session: LostSession; tab: RestoredTab }>
}

/** A page with nothing on it to bring back: what Chrome opens blank. */
export function isBlankPage(url: string): boolean {
  return url === '' || url === 'about:blank' || url.startsWith('chrome://newtab') || url.startsWith('chrome://new-tab-page')
}

/**
 * Plan a restore of `lost` into the browser as it is now. A page still open
 * is found by its target id (the same browser came back), else by its exact
 * URL; each page now open stands for one page of the lost browser at most.
 */
export function planRestore(lost: LostBrowser, openNow: readonly OpenPage[]): RestorePlan {
  const claimed = new Set<string>()
  const kept = new Map<string, string>()
  const claim = (page: OpenPage | undefined) => {
    if (page) claimed.add(page.id)
    return page
  }
  // By id first, for every page, so a page found by URL never takes another's own target.
  for (const page of lost.pages) {
    const same = claim(openNow.find(open => open.id === page.targetId && !claimed.has(open.id)))
    if (same) kept.set(page.targetId, same.id)
  }
  for (const page of lost.pages) {
    if (kept.has(page.targetId) || isBlankPage(page.url)) continue
    const match = claim(openNow.find(open => open.url === page.url && !claimed.has(open.id)))
    if (match) kept.set(page.targetId, match.id)
  }

  const pageOf = (targetId: string | null) => (targetId ? lost.pages.find(page => page.targetId === targetId) : undefined)
  const reopenedBySession = new Set<string>()
  const sessions = lost.sessions.map((session) => {
    const page = pageOf(session.current)
    let tab: RestoredTab = null
    if (page && kept.has(page.targetId)) {
      tab = { kept: kept.get(page.targetId)! }
    } else if (page && !isBlankPage(page.url) && !reopenedBySession.has(page.targetId)) {
      tab = { reopen: page.url }
      reopenedBySession.add(page.targetId)
    }
    return { session, tab }
  })

  const reopen = lost.pages.filter(page => !kept.has(page.targetId) && !reopenedBySession.has(page.targetId) && !isBlankPage(page.url))
  return { kept, reopen, sessions }
}

/** The pages a restore would bring back: what the user is told is there to restore. */
export function restorablePageCount(lost: Pick<LostBrowser, 'pages'>): number {
  return lost.pages.filter(page => !isBlankPage(page.url)).length
}

function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s}s ago`
  const min = Math.round(s / 60)
  return min < 90 ? `${min} min ago` : `${Math.round(min / 60)} h ago`
}

/** What was seen of the browser going away, as one clause. */
export function lossCauseText(cause: LostBrowser['cause']): string {
  if (cause === 'ended') return 'the browser provider ended its session'
  return cause === 'exited' ? 'its process exited' : 'it stopped answering'
}

/**
 * What a restored session is told first on its next browser call. Only what
 * was seen and what the restore did; whether a page held something that
 * mattered is for the agent to look at. A browser that only stopped answering
 * is not said to have closed: when the restore found its pages still open, it
 * was the same browser, reached again.
 */
export function formatRestoreNotice(
  lost: Pick<LostBrowser, 'cause' | 'lostAt'>,
  restored: { pages: number; keptPages: number; url: string | null },
  options: { now?: number; duringCall?: boolean } = {},
): string {
  const now = options.now ?? Date.now()
  const when = options.duringCall ? 'while this call ran' : agoText(now - lost.lostAt)
  const went = lost.cause === 'unreachable'
    ? `The browser stopped answering ${when}`
    : `The browser closed by itself ${when} (${lossCauseText(lost.cause)})`
  // A page still open where it was: the browser that came back is the same one.
  const back = restored.keptPages > 0 ? 'was reached again' : 'was reopened'
  const reloaded = restored.pages - restored.keptPages
  const tabs = restored.pages === 0
    ? 'It had no pages to open again.'
    : restored.keptPages === restored.pages
      ? `${restored.pages === 1 ? 'Its tab was' : restored.pages === 2 ? 'Both its tabs were' : `All ${restored.pages} of its tabs were`} still open in the browser and kept as ${restored.pages === 1 ? 'it was' : 'they were'}.`
      : `${restored.pages === 1 ? 'Its tab was opened again at its last URL' : `Its ${restored.pages} tabs were opened again at their last URLs`}${restored.keptPages > 0 ? ` (${restored.keptPages} still open and kept as ${restored.keptPages === 1 ? 'it was' : 'they were'})` : ''}; ${reloaded === 1 ? 'the reloaded page is a fresh load' : `the ${reloaded} reloaded pages are fresh loads`}, so text typed into ${reloaded === 1 ? 'it' : 'them'} and refs from earlier snapshots are not carried over.`
  const here = restored.url ? ` This session is on ${restored.url}.` : ''
  return `[Browser restored] ${went} and ${back} ${options.duringCall ? 'after it' : 'before this call'}. ${tabs}${here}`
}
