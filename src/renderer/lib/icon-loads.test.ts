// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { firstLoadedIcon, recordIconOutcome, useLoadedIcons } from './icon-loads'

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

const requested = () => FakeImage.made.map((img) => img.src)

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

// The record is the window's, so every test uses hosts no other test touches.
describe('useLoadedIcons', () => {
  it('tries a page\'s candidates one at a time and settles on the first that loads', () => {
    const lists = [['https://a1.test/declared.png', 'https://a1.test/favicon.ico']]
    const { result } = renderHook(() => useLoadedIcons(lists))
    expect(result.current).toEqual([undefined])
    expect(requested(), 'the guess waits until the declared icon fails').toEqual(['https://a1.test/declared.png'])

    settle('https://a1.test/declared.png', false)
    expect(result.current).toEqual([undefined])
    expect(requested()).toEqual(['https://a1.test/declared.png', 'https://a1.test/favicon.ico'])

    settle('https://a1.test/favicon.ico', true)
    expect(result.current).toEqual(['https://a1.test/favicon.ico'])
  })

  it('answers null once every candidate has failed, and null at once for a page with none', () => {
    const { result } = renderHook(() => useLoadedIcons([['https://b1.test/favicon.ico'], []]))
    expect(result.current).toEqual([undefined, null])
    settle('https://b1.test/favicon.ico', false)
    expect(result.current).toEqual([null, null])
  })

  it('asks for a shared URL once, and reuses what it learned for the next card', () => {
    const shared = 'https://c1.test/favicon.ico'
    const first = renderHook(() => useLoadedIcons([[shared], [shared]]))
    const second = renderHook(() => useLoadedIcons([[shared]]))
    expect(requested()).toEqual([shared])
    settle(shared, true)
    expect(first.result.current).toEqual([shared, shared])
    expect(second.result.current).toEqual([shared])

    const later = renderHook(() => useLoadedIcons([[shared]]))
    expect(later.result.current, 'known before any request').toEqual([shared])
    expect(requested()).toHaveLength(1)
  })

  it('takes a list rebuilt every render without asking again', () => {
    const { result, rerender } = renderHook(() => useLoadedIcons([['https://d1.test/favicon.ico']]))
    rerender()
    rerender()
    expect(requested()).toEqual(['https://d1.test/favicon.ico'])
    settle('https://d1.test/favicon.ico', true)
    expect(result.current).toEqual(['https://d1.test/favicon.ico'])
  })

  it('picks up an outcome a mounted favicon recorded', () => {
    const { result } = renderHook(() => useLoadedIcons([['https://e1.test/favicon.ico']]))
    act(() => recordIconOutcome('https://e1.test/favicon.ico', 'loaded'))
    expect(result.current).toEqual(['https://e1.test/favicon.ico'])
    expect(firstLoadedIcon(['https://e1.test/favicon.ico'])).toBe('https://e1.test/favicon.ico')
  })
})
