// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { getToolRenderer } from '../renderers'

/** An off-screen image the test settles by hand; jsdom never loads one by itself. */
class FakeImage {
  static made: FakeImage[] = []
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  src = ''
  constructor() {
    FakeImage.made.push(this)
  }
}

function settle(href: string, ok: boolean) {
  const img = FakeImage.made.find((i) => i.src === href)
  if (!img) throw new Error(`never requested: ${href}`)
  act(() => (ok ? img.onload?.() : img.onerror?.()))
}

beforeEach(() => {
  FakeImage.made = []
  vi.stubGlobal('Image', FakeImage)
})
afterEach(() => vi.unstubAllGlobals())

/** A tool result in the container formatter's shape (agent-container/src/tools/web/format-results.ts). */
function searchResult(hits: { url: string; favicon?: string }[]): string {
  const links = hits.map((h, i) => ({ title: `Result ${i + 1}`, url: h.url, published: '', ...(h.favicon ? { favicon: h.favicon } : {}) }))
  const blocks = hits.map((h, i) => `${i + 1}. Result ${i + 1}\n   ${h.url}\n   snippet ${i + 1}\n`)
  return [`Links: ${JSON.stringify(links)}`, '', ...blocks].join('\n')
}

function strip(result: string) {
  const input = { query: 'q' }
  const CollapsedContent = getToolRenderer('mcp__web__web_search', input)!.CollapsedContent!
  return render(<CollapsedContent input={input} result={result} isError={false} />).container
}

const shownIcons = (container: HTMLElement) => [...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))

describe('web search source strip', () => {
  it('shows the sources whose icons load ahead of the ones that do not', () => {
    const hits: { url: string; favicon?: string }[] = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ url: `https://s${n}.strip.test/page` }))
    hits[0].favicon = 'https://cdn.strip.test/s1.png'
    const container = strip(searchResult(hits))

    expect(shownIcons(container), 'a globe until an icon has loaded').toEqual([])
    expect(container.textContent).toContain('+2')
    expect(FakeImage.made.map((i) => i.src), 'every source is tried, its vendor icon first').toEqual([
      'https://cdn.strip.test/s1.png',
      ...[2, 3, 4, 5, 6, 7].map((n) => `https://s${n}.strip.test/favicon.ico`),
    ])

    settle('https://s6.strip.test/favicon.ico', true)
    settle('https://s7.strip.test/favicon.ico', true)
    settle('https://s2.strip.test/favicon.ico', false)
    settle('https://cdn.strip.test/s1.png', true)

    // Loaded first in the vendor's order (1, 6, 7), then the ones still loading (3, 4); 2 failed and 5 is past the cut.
    expect(shownIcons(container)).toEqual([
      'https://cdn.strip.test/s1.png',
      'https://s6.strip.test/favicon.ico',
      'https://s7.strip.test/favicon.ico',
    ])
    expect(container.querySelectorAll('svg')).toHaveLength(2)
    expect(container.textContent).toContain('+2')
  })

  it("falls back to the host's /favicon.ico when the vendor's icon fails", () => {
    const container = strip(searchResult([{ url: 'https://t1.strip.test/a', favicon: 'https://cdn.t1.strip.test/x.png' }]))
    settle('https://cdn.t1.strip.test/x.png', false)
    settle('https://t1.strip.test/favicon.ico', true)
    expect(shownIcons(container)).toEqual(['https://t1.strip.test/favicon.ico'])
  })
})
