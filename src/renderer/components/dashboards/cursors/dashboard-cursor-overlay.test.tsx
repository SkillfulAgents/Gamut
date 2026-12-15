// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentAvatarAccent } from '@shared/lib/types/agent-avatar-orbs'
import {
  DASHBOARD_LAYOUT_CHANGED_TYPE,
  DASHBOARD_LOCATE_REQUEST_TYPE,
  DASHBOARD_LOCATE_RESULT_TYPE,
  DASHBOARD_POINTER_TYPE,
  DASHBOARD_SCROLL_TO_TYPE,
  type DashboardLocateItem,
  type DashboardLocated,
} from '@shared/lib/dashboard-inspect-schema'
import {
  DASHBOARD_POINTER_IDLE_MS,
  type DashboardPointerAnchor,
  type DashboardPointerEvent,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import type { PersonColor } from '@shared/lib/person-color'
import { applyPointerEvent, CURSOR_NAME_ON_ARRIVAL_MS, EMPTY_CURSOR_ROSTER, LOOK_RING_MS, MAX_DRAWN_CURSORS, pruneCursorRoster, type CursorRoster } from './cursor-roster'
import { CURSOR_HOVER_HIDE_MS, CURSOR_HOVER_SHOW_MS, DashboardCursorOverlay } from './dashboard-cursor-overlay'

const OWN_TAB = 'own-tab-0001'
const START = 1_000_000
const BASE = '/api/agents/a/artifacts/revenue/'

let frame: HTMLIFrameElement
// One ref for a test, as a component has: a new one each render would be a new frame to the hooks.
let frameRef: { current: HTMLIFrameElement }
let posted: Array<Record<string, unknown>>
/** The page's own route, and where its boxes start: a test moves either to play a navigation or a scroll. */
let page: { route: string; shiftX: number }

/**
 * A page of 100 px boxes: `#box-N` is at x = N * 100, y = 0. `#below` and
 * `#above` are out of view, and `#gone` is not on the page.
 */
function boxOf(selector: string): Omit<DashboardLocated, 'key'> | null {
  if (selector === '#gone') return null
  if (selector === '#below') return { rect: { x: 300, y: 2_000, width: 100, height: 100 }, inView: false }
  if (selector === '#above') return { rect: { x: 300, y: -500, width: 100, height: 100 }, inView: false }
  return { rect: { x: Number(selector.replace('#box-', '')) * 100 + page.shiftX, y: 0, width: 100, height: 100 }, inView: true }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  frame = document.createElement('iframe')
  frame.src = `http://localhost:3000${BASE}`
  document.body.appendChild(frame)
  frameRef = { current: frame }
  posted = []
  page = { route: '', shiftX: 0 }
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((message: Record<string, unknown>) => { posted.push(message) }) as never)
})

afterEach(() => {
  frame.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** A message as the frame's window would send it (or another window, to check it is ignored). */
function fromFrame(data: unknown, source: Window | null = frame.contentWindow) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data, source })) })
}
const asks = () => posted.filter(message => message.type === DASHBOARD_LOCATE_REQUEST_TYPE)
/** The page answers the app's newest question, as the inspector would. */
function answer(source: Window | null = frame.contentWindow) {
  const ask = asks().at(-1)
  if (!ask) return
  const located = (ask.anchors as DashboardLocateItem[]).flatMap((item) => {
    const box = boxOf(item.selector)
    return box ? [{ key: item.key, ...box }] : []
  })
  fromFrame({ type: DASHBOARD_LOCATE_RESULT_TYPE, id: ask.id, url: `http://localhost:3000${BASE}${page.route}`, basePath: BASE, located }, source)
}
/** Your own pointer, in the frame's pixels; null when it leaves. */
function movePointer(point: { x: number; y: number } | null) {
  fromFrame({
    type: DASHBOARD_POINTER_TYPE,
    at: point ? { anchor: { selector: '#box-0', fx: 0, fy: 0 }, url: `http://localhost:3000${BASE}`, basePath: BASE, ...point } : null,
  })
}

const anchor = (selector: string, route = '/'): DashboardPointerAnchor => ({ selector, fx: 0.5, fy: 0.5, route })
function event(kind: 'position' | 'look', id: string, at: DashboardPointerAnchor, over: { tabId?: string; color?: PersonColor } = {}): DashboardPointerEvent {
  return { kind, sender: { id, name: `${id[0].toUpperCase()}${id.slice(1)} Rivera`, avatarColor: over.color ?? 'tonal-green' }, tabId: over.tabId ?? `${id}-tab-0001`, anchor: at }
}
function rosterOf(events: DashboardPointerEvent[], from: CursorRoster = EMPTY_CURSOR_ROSTER): CursorRoster {
  return events.reduce((roster, next) => applyPointerEvent(roster, next, Date.now(), OWN_TAB), from)
}

/** The overlay as its owner mounts it: a roster without what has run out, drawn at the owner's time. */
function overlay(roster: CursorRoster, props: { frameLoads?: number; onFollowed?: () => void } = {}) {
  const now = Date.now()
  return <DashboardCursorOverlay roster={pruneCursorRoster(roster, now)} now={now} frameRef={frameRef} frameLoads={props.frameLoads ?? 0} onFollowed={props.onFollowed} />
}
function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms) })
}
const cursor = () => screen.getByTestId('dashboard-cursor')
const label = () => screen.getByTestId('dashboard-cursor-name')

describe('DashboardCursorOverlay', () => {
  it("draws an arrow in the person's color at the point of the element the page found", () => {
    render(overlay(rosterOf([event('position', 'sam', { selector: '#box-2', fx: 0.25, fy: 0.75, route: '/' }, { color: 'tonal-pink' })])))
    // Nothing is drawn on the app's own guess: only where the page says the element is.
    expect(screen.queryByTestId('dashboard-cursor')).toBeNull()
    expect(asks().at(-1)?.anchors).toEqual([{ key: 'sam:sam-tab-0001', selector: '#box-2', fx: 0.25, fy: 0.75 }])

    answer()
    // A quarter across and three quarters down a 100 px box that starts at x = 200.
    expect(cursor().style.transform).toBe('translate(225px, 75px)')
    expect(cursor().querySelector('path')?.getAttribute('fill')).toBe(agentAvatarAccent('tonal-pink'))
    expect(cursor().querySelector('path')?.getAttribute('stroke')).toBe('#ffffff')
    // The tip is the path's first point: the arrow points at the spot itself.
    expect(cursor().querySelector('path')?.getAttribute('d')).toMatch(/^M0 0 /)
  })

  it('draws nothing for an anchor the page cannot find, or one of another page of the dashboard', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#gone')), event('position', 'priya', anchor('#box-1', '/reports'))])))
    answer()
    expect(screen.queryByTestId('dashboard-cursor')).toBeNull()
    expect(screen.queryByTestId('dashboard-cursor-edge-chip')).toBeNull()

    // This window goes to the page Priya is on: her arrow is drawn there.
    page.route = 'reports'
    fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
    answer()
    expect(screen.getAllByTestId('dashboard-cursor').map(arrow => arrow.dataset.cursorKey)).toEqual(['priya:priya-tab-0001'])
  })

  it('believes only the frame\'s own window', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#box-2'))])))
    answer(window)
    expect(screen.queryByTestId('dashboard-cursor')).toBeNull()
    answer()
    expect(cursor()).toBeInTheDocument()
  })

  it('keeps a cursor that moved where it was drawn until the page says where it is now', () => {
    const first = rosterOf([event('position', 'sam', anchor('#box-2'))])
    const { rerender } = render(overlay(first))
    answer()
    expect(cursor().style.transform).toBe('translate(250px, 50px)')

    // Asked about the new anchor, not answered yet: the old box with the new
    // fractions, or no arrow at all, would both be a jump to somewhere it is not.
    rerender(overlay(rosterOf([event('position', 'sam', { selector: '#box-6', fx: 0.1, fy: 0.1, route: '/' })], first)))
    expect(asks().at(-1)?.anchors).toEqual([{ key: 'sam:sam-tab-0001', selector: '#box-6', fx: 0.1, fy: 0.1 }])
    expect(cursor().style.transform).toBe('translate(250px, 50px)')
    answer()
    expect(cursor().style.transform).toBe('translate(610px, 10px)')
  })

  it('asks the page again when its layout changes', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#box-2'))])))
    answer()
    expect(cursor().style.transform).toBe('translate(250px, 50px)')
    page.shiftX = 400
    const asked = asks().length
    fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
    expect(asks()).toHaveLength(asked + 1)
    answer()
    expect(cursor().style.transform).toBe('translate(650px, 50px)')
  })

  it('shows the name for a few seconds from when the arrow is drawn, and again for each arrival', () => {
    const first = rosterOf([event('position', 'sam', anchor('#box-2'))])
    const { rerender } = render(overlay(first))
    answer()
    // CSS runs the few seconds, from the moment the label is on the page: no timer here can run out unseen.
    expect(label()).toHaveTextContent('Sam')
    expect(label().style.animationDuration).toBe(`${CURSOR_NAME_ON_ARRIVAL_MS}ms`)
    expect(label()).not.toHaveClass('dashboard-cursor-label-hovered')
    expect(vi.getTimerCount()).toBe(0)

    // An ordinary move keeps the label it has: its time is not started over.
    const shown = label()
    advance(1_000)
    const moved = rosterOf([event('position', 'sam', anchor('#box-3'))], first)
    rerender(overlay(moved))
    answer()
    expect(label()).toBe(shown)

    // A move after resting is an arrival: a new label, whose animation starts from the top.
    advance(DASHBOARD_POINTER_IDLE_MS)
    rerender(overlay(rosterOf([event('position', 'sam', anchor('#box-4'))], moved)))
    answer()
    expect(label()).not.toBe(shown)
    expect(label().style.animationDuration).toBe(`${CURSOR_NAME_ON_ARRIVAL_MS}ms`)
  })

  it('shows the name after your pointer rests on the arrow, and takes it down a little after you leave', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#box-2'))])))
    answer()
    expect(label().dataset.hovered).toBeUndefined()

    // The arrow's middle is at (258, 59.5).
    movePointer({ x: 260, y: 60 })
    advance(CURSOR_HOVER_SHOW_MS - 1)
    expect(label()).not.toHaveClass('dashboard-cursor-label-hovered')
    advance(1)
    expect(label()).toHaveClass('dashboard-cursor-label-hovered')
    expect(label().dataset.hovered).toBe('true')

    movePointer({ x: 400, y: 300 })
    advance(CURSOR_HOVER_HIDE_MS - 1)
    expect(label()).toHaveClass('dashboard-cursor-label-hovered')
    advance(1)
    expect(label()).not.toHaveClass('dashboard-cursor-label-hovered')
    expect(label().dataset.hovered).toBeUndefined()
  })

  it('takes the name down when your pointer leaves the page, and ignores a pointer another window reports', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#box-2'))])))
    answer()
    fromFrame({ type: DASHBOARD_POINTER_TYPE, at: { anchor: { selector: '#box-0', fx: 0, fy: 0 }, url: 'http://localhost:3000/', x: 260, y: 60 } }, window)
    advance(CURSOR_HOVER_SHOW_MS)
    expect(label()).not.toHaveClass('dashboard-cursor-label-hovered')

    movePointer({ x: 260, y: 60 })
    advance(CURSOR_HOVER_SHOW_MS)
    expect(label()).toHaveClass('dashboard-cursor-label-hovered')
    movePointer(null)
    advance(CURSOR_HOVER_HIDE_MS)
    expect(label()).not.toHaveClass('dashboard-cursor-label-hovered')
  })

  it('does not flash a name for a pointer passing over an arrow', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#box-2'))])))
    answer()
    movePointer({ x: 260, y: 60 })
    advance(CURSOR_HOVER_SHOW_MS - 50)
    movePointer({ x: 400, y: 300 })
    advance(1_000)
    expect(label()).not.toHaveClass('dashboard-cursor-label-hovered')
  })

  it('fades an idle cursor and restores it when it moves', () => {
    const first = rosterOf([event('position', 'sam', anchor('#box-2'))])
    const { rerender } = render(overlay(first))
    answer()
    expect(cursor()).not.toHaveClass('dashboard-cursor-idle')

    // The owner's clock reaches the roster's deadline and draws again.
    advance(DASHBOARD_POINTER_IDLE_MS)
    rerender(overlay(first))
    expect(cursor()).toHaveClass('dashboard-cursor-idle')
    expect(cursor().dataset.idle).toBe('true')

    rerender(overlay(rosterOf([event('position', 'sam', anchor('#box-4'))], first)))
    answer()
    expect(cursor()).not.toHaveClass('dashboard-cursor-idle')
    expect(cursor().style.transform).toBe('translate(450px, 50px)')
  })

  it(`draws at most ${MAX_DRAWN_CURSORS} arrows`, () => {
    render(overlay(rosterOf(Array.from({ length: 11 }, (_, index) => event('position', `person${index}`, anchor(`#box-${index}`))))))
    expect(asks().at(-1)?.anchors).toHaveLength(MAX_DRAWN_CURSORS)
    answer()
    expect(screen.getAllByTestId('dashboard-cursor')).toHaveLength(MAX_DRAWN_CURSORS)
  })

  it('shows a chip at the edge for a cursor scrolled out of view, which asks the page to scroll there on a click', () => {
    const onFollowed = vi.fn()
    render(overlay(rosterOf([event('position', 'priya', anchor('#below')), event('position', 'sam', anchor('#above'))]), { onFollowed }))
    answer()
    expect(screen.queryByTestId('dashboard-cursor')).toBeNull()
    const chips = screen.getAllByRole('button')
    expect(chips.map(chip => chip.getAttribute('aria-label'))).toEqual([
      'Priya Rivera is pointing outside your view. Scroll there',
      'Sam Rivera is pointing outside your view. Scroll there',
    ])
    const [below, above] = chips
    expect(below).toHaveClass('dashboard-cursor-edge-chip-below')
    expect(below).toHaveTextContent('Priya')
    expect(above).toHaveClass('dashboard-cursor-edge-chip-above')

    fireEvent.click(below)
    expect(posted.filter(message => message.type === DASHBOARD_SCROLL_TO_TYPE)).toEqual([{ type: DASHBOARD_SCROLL_TO_TYPE, selector: '#below' }])
    expect(onFollowed).toHaveBeenCalledOnce()
  })

  it('draws a ring for each person who calls for a look at the same time, in their own color', () => {
    const together = rosterOf([
      event('look', 'sam', anchor('#box-2'), { color: 'tonal-blue' }),
      event('look', 'nora', anchor('#box-2'), { color: 'tonal-pink' }),
      event('look', 'vic', anchor('#box-6'), { color: 'tonal-green' }),
    ])
    const { rerender } = render(overlay(together))
    answer()
    const rings = screen.getAllByTestId('dashboard-cursor-look')
    // Two on the same spot and one elsewhere: none stands in for another.
    expect(rings.map(ring => ring.style.transform)).toEqual(['translate(250px, 50px)', 'translate(250px, 50px)', 'translate(650px, 50px)'])
    expect(new Set(rings.map(ring => (ring.firstElementChild as HTMLElement).style.borderColor)).size).toBe(3)
    expect(screen.getAllByTestId('dashboard-cursor')).toHaveLength(3)

    // One more arrives while the first three are still playing: they are the same elements, so their animation is not restarted.
    advance(LOOK_RING_MS / 2)
    const later = rosterOf([event('look', 'ana', anchor('#box-4'), { color: 'tonal-blue' })], together)
    rerender(overlay(later))
    answer()
    const withLater = screen.getAllByTestId('dashboard-cursor-look')
    expect(withLater).toHaveLength(4)
    expect(withLater.slice(0, 3)).toEqual(rings)

    // The first three end; the later one is still playing.
    advance(LOOK_RING_MS / 2)
    rerender(overlay(later))
    expect(screen.getAllByTestId('dashboard-cursor-look').map(ring => ring.style.transform)).toEqual(['translate(450px, 50px)'])
  })

  it('draws a ring for a look, where it points, and removes it when it has played', () => {
    const resting = rosterOf([event('position', 'sam', anchor('#box-2'), { color: 'tonal-blue' })])
    const { rerender } = render(overlay(resting))
    answer()
    expect(screen.queryByTestId('dashboard-cursor-look')).toBeNull()
    const before = label()

    advance(1_000)
    const looked = rosterOf([event('look', 'sam', anchor('#box-5'), { color: 'tonal-blue' })], resting)
    rerender(overlay(looked))
    answer()
    const ring = screen.getByTestId('dashboard-cursor-look')
    // The ring's middle and the arrow's tip are the same spot.
    expect(ring.style.transform).toBe('translate(550px, 50px)')
    expect(cursor().style.transform).toBe('translate(550px, 50px)')
    expect((ring.firstElementChild as HTMLElement).style.borderColor).not.toBe('')
    // A look is an arrival: the name is shown again.
    expect(label()).not.toBe(before)

    // The owner's clock passes the ring's end and draws again.
    advance(LOOK_RING_MS)
    rerender(overlay(looked))
    expect(screen.queryByTestId('dashboard-cursor-look')).toBeNull()
    expect(cursor()).toBeInTheDocument()
  })

  it("never draws this tab's own cursor", () => {
    render(overlay(rosterOf([event('position', 'me', anchor('#box-1'), { tabId: OWN_TAB }), event('position', 'me', anchor('#box-3'), { tabId: 'my-other-tab' })])))
    answer()
    expect(screen.getAllByTestId('dashboard-cursor').map(arrow => arrow.dataset.cursorKey)).toEqual(['me:my-other-tab'])
  })

  it('takes no click from the dashboard: only the layer\'s own chips do', () => {
    render(overlay(rosterOf([event('position', 'sam', anchor('#box-2'))])))
    answer()
    // dashboard-cursors.css: `.dashboard-cursor-layer { pointer-events: none }`, and `auto` only on an edge chip.
    expect(screen.getByTestId('dashboard-cursors')).toHaveClass('dashboard-cursor-layer')
    expect(cursor()).toHaveAttribute('aria-hidden', 'true')
  })
})
