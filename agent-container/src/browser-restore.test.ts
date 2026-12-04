import { describe, expect, it } from 'vitest'
import { formatRestoreNotice, planRestore, restorablePageCount } from './browser-restore'
import type { LostBrowser, LostSession } from './browser-state'

function lostBrowser(pages: Array<[string, string]>, sessions: LostSession[], cause: LostBrowser['cause'] = 'ended'): LostBrowser {
  return {
    location: 'host',
    lostAt: 1_000_000,
    cause,
    pages: pages.map(([targetId, url]) => ({ targetId, url, title: '' })),
    sessions,
  }
}

const session = (id: string, current: string | null, opened: string[] = current ? [current] : []): LostSession => ({ ids: [id], opened, current })

describe('planRestore', () => {
  it('opens every page again in a fresh browser, each session on its own tab', () => {
    const lost = lostBrowser(
      [['A', 'https://mail.example/inbox'], ['B', 'https://shop.example/cart'], ['C', 'https://docs.example/']],
      [session('s1', 'A', ['A', 'C']), session('s2', 'B')],
    )

    const plan = planRestore(lost, [{ id: 'launch', url: 'about:blank' }])

    expect(plan.kept.size).toBe(0)
    expect(plan.sessions.map(s => s.tab)).toEqual([{ reopen: 'https://mail.example/inbox' }, { reopen: 'https://shop.example/cart' }])
    // A session's own tab opens its page: only the rest open in tabs of their own.
    expect(plan.reopen.map(p => p.targetId)).toEqual(['C'])
  })

  it('keeps the pages of a browser that came back with them, by target id', () => {
    const lost = lostBrowser([['A', 'https://mail.example/inbox'], ['B', 'https://shop.example/cart']], [session('s1', 'A', ['A', 'B'])])

    // The same session, reached again: the same targets, one navigated since.
    const plan = planRestore(lost, [{ id: 'A', url: 'https://mail.example/inbox/42' }, { id: 'B', url: 'https://shop.example/cart' }])

    expect([...plan.kept]).toEqual([['A', 'A'], ['B', 'B']])
    expect(plan.sessions[0].tab).toEqual({ kept: 'A' })
    expect(plan.reopen).toEqual([])
  })

  it('finds a page still open at the same address when its id changed, once per page', () => {
    const lost = lostBrowser([['A', 'https://a.example/'], ['B', 'https://a.example/']], [])

    const plan = planRestore(lost, [{ id: 'X', url: 'https://a.example/' }])

    expect([...plan.kept]).toEqual([['A', 'X']])
    expect(plan.reopen.map(p => p.targetId)).toEqual(['B'])
  })

  it('never lets an address match take a page that is still open by its own id', () => {
    const lost = lostBrowser([['A', 'https://a.example/'], ['B', 'https://a.example/']], [])

    const plan = planRestore(lost, [{ id: 'B', url: 'https://a.example/' }])

    expect(plan.kept.get('B')).toBe('B')
    expect(plan.kept.has('A')).toBe(false)
    expect(plan.reopen.map(p => p.targetId)).toEqual(['A'])
  })

  it('opens no blank page again, and leaves a session that was on one on the tab it attaches on', () => {
    const lost = lostBrowser([['A', 'about:blank'], ['B', 'chrome://newtab/'], ['C', 'https://c.example/']], [session('s1', 'A'), session('s2', null)])

    const plan = planRestore(lost, [{ id: 'launch', url: 'about:blank' }])

    expect(plan.sessions.map(s => s.tab)).toEqual([null, null])
    expect(plan.reopen.map(p => p.targetId)).toEqual(['C'])
    expect(plan.kept.size).toBe(0)
  })

  it('opens a page two sessions were on once: the first one\'s tab opens it, the second\'s stays blank', () => {
    const lost = lostBrowser([['A', 'https://a.example/']], [session('s1', 'A'), session('s2', 'A')])

    const plan = planRestore(lost, [])

    expect(plan.sessions.map(s => s.tab)).toEqual([{ reopen: 'https://a.example/' }, null])
    expect(plan.reopen).toEqual([])
  })
})

describe('restorablePageCount', () => {
  it('counts the pages a restore would open, not blank ones', () => {
    expect(restorablePageCount(lostBrowser([['A', 'about:blank'], ['B', 'https://b.example/'], ['C', '']], []))).toBe(1)
  })
})

describe('formatRestoreNotice', () => {
  const lost = { cause: 'ended' as const, lostAt: 1_000_000 }

  it('says when and why the browser went, what came back, and where the session is', () => {
    const notice = formatRestoreNotice(lost, { pages: 3, keptPages: 0, url: 'https://mail.example/inbox' }, { now: 1_000_000 + 6 * 60_000 })

    expect(notice).toBe(
      '[Browser restored] The browser closed by itself 6 min ago (the browser provider ended its session) and was reopened before this call. ' +
      'Its 3 tabs were opened again at their last URLs; the 3 reloaded pages are fresh loads, so text typed into them and refs from earlier snapshots are not carried over. ' +
      'This session is on https://mail.example/inbox.',
    )
  })

  it('says a browser that only stopped answering was reached again, with its pages as they were, and not that it closed', () => {
    const notice = formatRestoreNotice({ cause: 'unreachable', lostAt: 1_000_000 }, { pages: 2, keptPages: 2, url: null }, { now: 1_000_000 + 30_000 })

    expect(notice).toBe('[Browser restored] The browser stopped answering 30s ago and was reached again before this call. Both its tabs were still open in the browser and kept as they were.')
    expect(formatRestoreNotice({ cause: 'unreachable', lostAt: 1_000_000 }, { pages: 1, keptPages: 1, url: null }, { now: 1_000_000 }))
      .toContain('Its tab was still open in the browser and kept as it was.')
    expect(formatRestoreNotice({ cause: 'unreachable', lostAt: 1_000_000 }, { pages: 3, keptPages: 3, url: null }, { now: 1_000_000 }))
      .toContain('All 3 of its tabs were still open')
  })

  it('says a browser that stopped answering and could not be reached again was reopened', () => {
    const notice = formatRestoreNotice({ cause: 'unreachable', lostAt: 1_000_000 }, { pages: 2, keptPages: 0, url: null }, { now: 1_000_000 + 30_000 })

    expect(notice).toContain('The browser stopped answering 30s ago and was reopened before this call. Its 2 tabs were opened again at their last URLs')
    expect(notice).not.toContain('closed')
  })

  it('tells the session whose call failed on it that it happened during that call', () => {
    const notice = formatRestoreNotice(lost, { pages: 1, keptPages: 0, url: 'https://a.example/' }, { duringCall: true })

    expect(notice).toContain('closed by itself while this call ran (the browser provider ended its session) and was reopened after it.')
    expect(notice).toContain('Its tab was opened again at its last URL; the reloaded page is a fresh load, so text typed into it')
  })

  it('counts the pages that came back as they were apart from those reloaded', () => {
    const notice = formatRestoreNotice(lost, { pages: 3, keptPages: 1, url: null }, { now: 1_000_000 })

    expect(notice).toContain('Its 3 tabs were opened again at their last URLs (1 still open and kept as it was); the 2 reloaded pages are fresh loads')
  })

  it('says so when there was nothing to open again', () => {
    expect(formatRestoreNotice(lost, { pages: 0, keptPages: 0, url: null }, { now: 1_000_000 })).toContain('It had no pages to open again.')
  })
})

describe('formatRestoreNotice for the container\'s own Chrome', () => {
  it('says its process exited rather than that a provider ended it', () => {
    expect(formatRestoreNotice({ cause: 'exited', lostAt: 1_000_000 }, { pages: 1, keptPages: 0, url: null }, { now: 1_000_000 + 5_000 }))
      .toContain('5s ago (its process exited)')
  })
})
