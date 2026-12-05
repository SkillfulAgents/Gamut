import { describe, expect, it } from 'vitest'
import { browserLossMessage, MAX_LISTED_TABS, MAX_URL_LENGTH, tabsOfSession } from './browser-loss'

const AT = Date.parse('2026-12-04T18:32:05.123Z')
const page = (targetId: string, url: string) => ({ targetId, url, title: targetId })

describe('tabsOfSession', () => {
  const pages = [
    page('A', 'https://mail.example.com/inbox'),
    page('B', 'about:blank'),
    page('C', 'https://example.com/settings'),
    page('D', ''),
    page('E', 'chrome://newtab/'),
  ]

  it("gives the only session every page that had something on it", () => {
    expect(tabsOfSession(pages, new Set(), true).map(p => p.targetId)).toEqual(['A', 'C'])
  })

  it('gives one of several sessions the pages it opened', () => {
    expect(tabsOfSession(pages, new Set(['C', 'B']), false).map(p => p.targetId)).toEqual(['C'])
    expect(tabsOfSession(pages, new Set(), false)).toEqual([])
  })
})

describe('browserLossMessage', () => {
  it("says what was seen and when, and lists the session's tabs, as a hidden system message", () => {
    expect(browserLossMessage('ended', AT, [page('A', 'https://mail.example.com/inbox'), page('C', 'https://example.com/settings')])).toBe(
      '[SYSTEM] The browser closed at 2026-12-04T18:32:05Z: the browser provider ended its session.\n' +
      "This session's tabs in it, at their last URLs:\n" +
      '- https://mail.example.com/inbox\n' +
      '- https://example.com/settings\n' +
      'Its pages, and refs from earlier snapshots, are gone. browser_open starts a new browser.',
    )
  })

  it('names each cause by what was seen', () => {
    expect(browserLossMessage('exited', AT, [])).toContain('The browser closed at 2026-12-04T18:32:05Z: its process exited.')
    expect(browserLossMessage('unreachable', AT, [])).toContain('The browser stopped answering at 2026-12-04T18:32:05Z and was closed.')
    expect(browserLossMessage('no-pages', AT, [])).toBe(
      '[SYSTEM] The browser was closed at 2026-12-04T18:32:05Z: no page was left open in it.\n' +
      'Its pages, and refs from earlier snapshots, are gone. browser_open starts a new browser.',
    )
  })

  it('says so when the session had no pages', () => {
    expect(browserLossMessage('ended', AT, [])).toContain('\nThis session had no pages open in it.\n')
  })

  it('lists so many tabs and counts the rest, and cuts a long URL', () => {
    const many = Array.from({ length: MAX_LISTED_TABS + 3 }, (_, i) => page(`T${i}`, `https://example.com/${i}`))
    const text = browserLossMessage('ended', AT, many)
    expect(text.split('\n').filter(line => line.startsWith('- https://'))).toHaveLength(MAX_LISTED_TABS)
    expect(text).toContain('\n- and 3 more\n')

    const long = `data:text/html,${'x'.repeat(5_000)}`
    const line = browserLossMessage('ended', AT, [page('L', long)]).split('\n').find(l => l.startsWith('- data:'))!
    expect(line).toBe(`- ${long.slice(0, MAX_URL_LENGTH)}…`)
  })
})
