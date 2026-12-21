// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DASHBOARD_HOST_FEATURES_TYPE,
  DASHBOARD_LAYOUT_CHANGED_TYPE,
  DASHBOARD_LOCATE_REQUEST_TYPE,
  DASHBOARD_LOCATE_RESULT_TYPE,
  DASHBOARD_LOOK_TYPE,
  DASHBOARD_POINTER_DOWN_TYPE,
  DASHBOARD_POINTER_TYPE,
  DASHBOARD_SCROLL_TO_TYPE,
  type DashboardLocateItem,
} from '@shared/lib/dashboard-inspect-schema'
import { scrollDashboardTo, useDashboardAnchorBoxes, useDashboardFrameComments, useDashboardFramePointer, useDashboardFramePointerDown } from './dashboard-frame'

const ANCHORS: DashboardLocateItem[] = [{ key: 'a', selector: '#chart', fx: 0.5, fy: 0.5 }]
const BASE = '/api/agents/a/artifacts/revenue/'

let frame: HTMLIFrameElement
// One ref for a test, as a component has: a new one each render would be a new frame to the hooks.
let frameRef: { current: HTMLIFrameElement }
const onContextMenu = vi.fn()
let posted: Array<{ message: Record<string, unknown>; origin: string }>

beforeEach(() => {
  frame = document.createElement('iframe')
  frame.src = `http://localhost:3000${BASE}`
  document.body.appendChild(frame)
  frameRef = { current: frame }
  posted = []
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((message: Record<string, unknown>, origin: string) => {
    posted.push({ message, origin })
  }) as never)
})

afterEach(() => {
  frame.remove()
  vi.restoreAllMocks()
})

/** A message as the frame's window would send it (or another window, to check it is ignored). */
function fromFrame(data: unknown, source: Window | null = frame.contentWindow) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data, source })) })
}
const lastAsked = () => posted.filter((p) => p.message.type === DASHBOARD_LOCATE_REQUEST_TYPE).at(-1)!
function answer(id: unknown, located: unknown, url = `http://localhost:3000${BASE}q3`) {
  fromFrame({ type: DASHBOARD_LOCATE_RESULT_TYPE, id, url, basePath: BASE, located })
}
const BOX = { key: 'a', rect: { x: 10, y: 20, width: 100, height: 50 }, inView: true }

describe('useDashboardAnchorBoxes', () => {
  it('asks the frame, at the origin its src names, where the anchors are, and draws from its answer', () => {
    const { result } = renderHook(() => useDashboardAnchorBoxes(frameRef, ANCHORS, 0))
    expect(result.current).toEqual({ route: null, boxes: new Map(), anchors: [] })
    expect(lastAsked()).toMatchObject({ origin: 'http://localhost:3000', message: { type: DASHBOARD_LOCATE_REQUEST_TYPE, anchors: ANCHORS } })

    answer(lastAsked().message.id, [BOX])
    expect(result.current.route).toBe('/q3')
    expect(result.current.boxes.get('a')).toEqual(BOX)
  })

  it('believes only the frame\'s own window, a well-formed answer, and the answer to its newest question', () => {
    const { result } = renderHook(() => useDashboardAnchorBoxes(frameRef, ANCHORS, 0))
    const id = lastAsked().message.id
    fromFrame({ type: DASHBOARD_LOCATE_RESULT_TYPE, id, located: [BOX] })
    fromFrame({ type: DASHBOARD_LOCATE_RESULT_TYPE, id, url: 'http://x/', located: [BOX] }, window)
    expect(result.current.boxes.size).toBe(0)
    answer(id, [{ key: 'a', rect: 'not a box', inView: true }])
    answer('someone-elses-question', [BOX])
    expect(result.current.boxes.size).toBe(0)

    // The page says its layout moved: the app asks again, and the older answer is now stale.
    fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
    expect(lastAsked().message.id).not.toBe(id)
    answer(id, [BOX])
    expect(result.current.boxes.size).toBe(0)
    answer(lastAsked().message.id, [{ ...BOX, inView: false }])
    expect(result.current.boxes.get('a')?.inView).toBe(false)
  })

  it('asks again when the frame loads a new document or the anchors change, and not at all with nothing to draw', () => {
    const { rerender, result } = renderHook(
      ({ anchors, loads }: { anchors: DashboardLocateItem[]; loads: number }) => useDashboardAnchorBoxes(frameRef, anchors, loads),
      { initialProps: { anchors: [] as DashboardLocateItem[], loads: 0 } },
    )
    expect(posted).toEqual([])
    fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
    expect(posted).toEqual([])

    rerender({ anchors: ANCHORS, loads: 0 })
    expect(posted).toHaveLength(1)
    // The same anchors in a new array are not a new question.
    rerender({ anchors: [...ANCHORS], loads: 0 })
    expect(posted).toHaveLength(1)
    rerender({ anchors: ANCHORS, loads: 1 })
    expect(posted).toHaveLength(2)
    answer(lastAsked().message.id, [BOX])
    expect(result.current.boxes.size).toBe(1)
    rerender({ anchors: [], loads: 1 })
    expect(result.current).toEqual({ route: null, boxes: new Map(), anchors: [] })
  })

  it('keeps two askers on one frame apart: each hears the other\'s answers, and takes only its own', () => {
    // The pointing layer and the cursor layer ask the same frame, and both hear every message from it.
    const pins = renderHook(() => useDashboardAnchorBoxes(frameRef, ANCHORS, 0))
    const cursors = renderHook(() => useDashboardAnchorBoxes(frameRef, [{ key: 'b', selector: '#total', fx: 0.1, fy: 0.9 }], 0))
    posted = []
    // One word from the page makes both ask at once.
    fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
    const asked = posted.filter((p) => p.message.type === DASHBOARD_LOCATE_REQUEST_TYPE).map((p) => p.message)
    expect(asked.map((message) => (message.anchors as DashboardLocateItem[])[0].key)).toEqual(['a', 'b'])
    expect(asked[0].id).not.toBe(asked[1].id)

    const OTHER = { key: 'b', rect: { x: 300, y: 40, width: 80, height: 30 }, inView: true }
    answer(asked[0].id, [BOX])
    answer(asked[1].id, [OTHER])
    expect([...pins.result.current.boxes.keys()]).toEqual(['a'])
    expect([...cursors.result.current.boxes.keys()]).toEqual(['b'])
    expect(cursors.result.current.boxes.get('b')).toEqual(OTHER)
  })

  it('says which anchors an answer is for, so a list that changed since waits for its own', () => {
    const { rerender, result } = renderHook(
      ({ anchors }: { anchors: DashboardLocateItem[] }) => useDashboardAnchorBoxes(frameRef, anchors, 0),
      { initialProps: { anchors: ANCHORS } },
    )
    answer(lastAsked().message.id, [BOX])
    expect(result.current.anchors).toEqual(ANCHORS)

    const moved = [{ ...ANCHORS[0], fx: 0.9 }]
    rerender({ anchors: moved })
    // Asked, not yet answered: the boxes on hand still belong to the older anchors.
    expect(lastAsked().message.anchors).toEqual(moved)
    expect(result.current.anchors).toEqual(ANCHORS)
    answer(lastAsked().message.id, [BOX])
    expect(result.current.anchors).toEqual(moved)
  })

  it('asks the page only about the protocol\'s own fields, and hands the asker back its items whole', () => {
    const kept = [{ ...ANCHORS[0], route: '/q3', note: 'the asker\'s own' }]
    const { result } = renderHook(() => useDashboardAnchorBoxes(frameRef, kept, 0))
    expect(lastAsked().message.anchors).toEqual(ANCHORS)
    answer(lastAsked().message.id, [BOX])
    expect(result.current.anchors).toEqual(kept)
  })

  it('keeps the same state, and draws nothing again, while the page\'s answers say nothing moved', () => {
    let renders = 0
    const { result } = renderHook(() => {
      renders += 1
      return useDashboardAnchorBoxes(frameRef, ANCHORS, 0)
    })
    /** The page says its layout moved (an animation that touches the DOM does, ten times a second), and answers the question that follows. */
    const layoutMoved = (located: unknown, url?: string) => {
      fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
      answer(lastAsked().message.id, located, url)
    }
    layoutMoved([BOX])
    const first = result.current
    // The same boxes again: a new answer each time, the same state.
    layoutMoved([{ ...BOX, rect: { ...BOX.rect } }])
    layoutMoved([{ ...BOX, rect: { ...BOX.rect } }])
    const settled = renders
    layoutMoved([{ ...BOX, rect: { ...BOX.rect } }])
    layoutMoved([{ ...BOX, rect: { ...BOX.rect } }])
    expect(result.current).toBe(first)
    expect(renders).toBe(settled)

    // Anything a caller draws from is a change: a box that moved or resized, the in-view flag, an anchor gone or new, the page.
    const changes: Array<[unknown, string?]> = [
      [[{ ...BOX, rect: { ...BOX.rect, y: 21 } }]],
      [[{ ...BOX, rect: { ...BOX.rect, y: 21, width: 101 } }]],
      [[{ ...BOX, rect: { ...BOX.rect, y: 21, width: 101 }, inView: false }]],
      [[]],
      [[{ ...BOX, key: 'b' }]],
      [[{ ...BOX, key: 'b' }], `http://localhost:3000${BASE}q4`],
    ]
    let before = result.current
    for (const [located, url] of changes) {
      layoutMoved(located, url)
      expect(result.current).not.toBe(before)
      before = result.current
    }
    expect(result.current).toEqual({ route: '/q4', boxes: new Map([['b', { ...BOX, key: 'b' }]]), anchors: ANCHORS })
  })
})

describe('useDashboardFrameComments', () => {
  it('tells the frame what the app does with it, on load and when that changes', () => {
    const { result, rerender } = renderHook(
      ({ comments, anchors, pointer }: { comments: boolean; anchors: boolean; pointer: boolean }) => useDashboardFrameComments(frameRef, { comments, anchors, pointer }, onContextMenu),
      { initialProps: { comments: true, anchors: false, pointer: false } },
    )
    expect(posted.at(-1)?.message).toEqual({ type: DASHBOARD_HOST_FEATURES_TYPE, comments: true, anchors: false, pointer: false })
    rerender({ comments: true, anchors: true, pointer: false })
    expect(posted.at(-1)?.message).toEqual({ type: DASHBOARD_HOST_FEATURES_TYPE, comments: true, anchors: true, pointer: false })
    // Cursors start being shared after the page loaded: the page is told then.
    rerender({ comments: true, anchors: true, pointer: true })
    expect(posted.at(-1)?.message).toEqual({ type: DASHBOARD_HOST_FEATURES_TYPE, comments: true, anchors: true, pointer: true })
    posted.length = 0
    act(() => result.current.announce())
    expect(posted).toEqual([{ origin: 'http://localhost:3000', message: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: true, anchors: true, pointer: true } }])
  })
})

describe('useDashboardFramePointerDown', () => {
  it('hears a press inside the frame only while watching, and only from the frame\'s own window', () => {
    const onPointerDown = vi.fn()
    const { rerender } = renderHook(({ watching }: { watching: boolean }) => useDashboardFramePointerDown(frameRef, watching, onPointerDown), { initialProps: { watching: false } })
    fromFrame({ type: DASHBOARD_POINTER_DOWN_TYPE })
    expect(onPointerDown).not.toHaveBeenCalled()

    rerender({ watching: true })
    fromFrame({ type: DASHBOARD_POINTER_DOWN_TYPE }, window)
    fromFrame({ type: DASHBOARD_LAYOUT_CHANGED_TYPE })
    fromFrame('gamut:dashboard-pointer-down')
    expect(onPointerDown).not.toHaveBeenCalled()
    fromFrame({ type: DASHBOARD_POINTER_DOWN_TYPE })
    expect(onPointerDown).toHaveBeenCalledOnce()
  })
})

describe('useDashboardFramePointer', () => {
  const AT = { anchor: { selector: '#chart', fx: 0.25, fy: 0.5 }, url: `http://localhost:3000${BASE}q3`, basePath: BASE }
  const POINTER = { type: DASHBOARD_POINTER_TYPE, at: { ...AT, x: 120, y: 80 } }
  const LOOK = { type: DASHBOARD_LOOK_TYPE, ...AT }

  it('hears where the pointer is, that it left, and a held press', () => {
    const onPointer = vi.fn()
    const onLook = vi.fn()
    renderHook(() => useDashboardFramePointer(frameRef, true, { onPointer, onLook }))
    fromFrame(POINTER)
    fromFrame({ type: DASHBOARD_POINTER_TYPE, at: null })
    fromFrame(LOOK)
    expect(onPointer.mock.calls).toEqual([[POINTER], [{ type: DASHBOARD_POINTER_TYPE, at: null }]])
    expect(onLook.mock.calls).toEqual([[LOOK]])
  })

  it('believes only the frame\'s own window and a well-formed message', () => {
    const onPointer = vi.fn()
    const onLook = vi.fn()
    renderHook(() => useDashboardFramePointer(frameRef, true, { onPointer, onLook }))
    fromFrame(POINTER, window)
    fromFrame(LOOK, window)
    // No coordinates, a fraction outside the box, a selector past its length, a look with no anchor.
    fromFrame({ type: DASHBOARD_POINTER_TYPE, at: AT })
    fromFrame({ type: DASHBOARD_POINTER_TYPE, at: { ...AT, x: 1, y: 1, anchor: { ...AT.anchor, fx: 2 } } })
    fromFrame({ type: DASHBOARD_POINTER_TYPE, at: { ...AT, x: 1, y: 1, anchor: { ...AT.anchor, selector: 'x'.repeat(601) } } })
    fromFrame({ type: DASHBOARD_POINTER_TYPE })
    fromFrame({ type: DASHBOARD_LOOK_TYPE, url: AT.url })
    fromFrame('gamut:dashboard-pointer')
    fromFrame(null)
    expect(onPointer).not.toHaveBeenCalled()
    expect(onLook).not.toHaveBeenCalled()
  })

  it('listens only while watching', () => {
    const onPointer = vi.fn()
    const { rerender } = renderHook(({ watching }: { watching: boolean }) => useDashboardFramePointer(frameRef, watching, { onPointer }), { initialProps: { watching: false } })
    fromFrame(POINTER)
    expect(onPointer).not.toHaveBeenCalled()
    rerender({ watching: true })
    fromFrame(POINTER)
    // A look with nobody to hear it is not an error.
    fromFrame(LOOK)
    expect(onPointer).toHaveBeenCalledOnce()
    rerender({ watching: false })
    fromFrame(POINTER)
    expect(onPointer).toHaveBeenCalledOnce()
  })
})

describe('scrollDashboardTo', () => {
  it('asks the frame, at the origin its src names, to bring an element into view', () => {
    scrollDashboardTo(frame, '#chart')
    expect(posted).toEqual([{ origin: 'http://localhost:3000', message: { type: DASHBOARD_SCROLL_TO_TYPE, selector: '#chart' } }])
    // No frame: nothing to ask.
    expect(() => scrollDashboardTo(null, '#chart')).not.toThrow()
  })
})
