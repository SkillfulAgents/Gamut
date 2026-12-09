// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardSnapshot } from '@shared/lib/dashboard-inspect-schema'

const inspect = vi.hoisted(() => vi.fn())
vi.mock('../comments/dashboard-frame', () => ({ inspectDashboard: (...args: unknown[]) => inspect(...args) }))

import { useDashboardRequestComposer } from './use-dashboard-request-composer'

const ELEMENT = { tag: 'div#chart', path: 'div#chart', text: 'Weekly bookings', rect: { x: 100, y: 100, width: 200, height: 100 }, selector: '#chart' }
function page(element: DashboardSnapshot['element']): DashboardSnapshot {
  return {
    url: 'http://localhost/api/agents/a/artifacts/revenue/', basePath: '/api/agents/a/artifacts/revenue/', title: '',
    viewport: { width: 800, height: 400 }, scroll: { x: 0, y: 0, width: 800, height: 400 }, devicePixelRatio: 1, selection: '',
    element, logs: [], droppedLogs: 0,
  }
}

function setup(raise = vi.fn(async () => ({}))) {
  const frame = document.createElement('iframe')
  frame.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, toJSON: () => ({}) })
  const onRaised = vi.fn()
  const hook = renderHook(() => useDashboardRequestComposer({ frameRef: { current: frame }, raise, onRaised }))
  return { ...hook, raise, onRaised, frame }
}

beforeEach(() => {
  inspect.mockReset().mockResolvedValue(page(ELEMENT))
})

describe('useDashboardRequestComposer', () => {
  it('asks the page what is under the pin and keeps the request at that element', async () => {
    const { result, raise, onRaised, frame } = setup()
    act(() => result.current.open())
    expect(result.current.state).toMatchObject({ phase: 'open', pin: null, target: null })

    await act(() => result.current.setPin({ x: 25, y: 37.5 }))
    // The pin is in percent of the frame; the page is asked in the frame's pixels.
    expect(inspect).toHaveBeenCalledWith(frame, { x: 200, y: 150 })
    expect(result.current.state).toMatchObject({ target: { rect: ELEMENT.rect, anchor: { selector: '#chart', fx: 0.5, fy: 0.5, route: '/' } } })

    await act(() => result.current.send('Split each bar by region'))
    expect(raise).toHaveBeenCalledWith({ anchor: { selector: '#chart', fx: 0.5, fy: 0.5, route: '/', tag: 'div#chart', text: 'Weekly bookings' }, body: 'Split each bar by region' })
    expect(onRaised).toHaveBeenCalledOnce()
    expect(result.current.state).toMatchObject({ phase: 'open', closing: true })
    await waitFor(() => expect(result.current.state.phase).toBe('closed'))
  })

  it('sends nothing without an element: not before a click, and not at a spot the page cannot name', async () => {
    const { result, raise } = setup()
    act(() => result.current.open())
    await act(() => result.current.send('change it'))
    expect(result.current.state).toMatchObject({ error: 'Click the part of the dashboard you want changed first.' })

    inspect.mockResolvedValue(page(null))
    await act(() => result.current.setPin({ x: 1, y: 1 }))
    // Said at the click, before anything is written.
    expect(result.current.state).toMatchObject({ target: null, error: 'Nothing the dashboard can name is at that spot. Click the part you want changed.' })
    await act(() => result.current.send('change it'))
    expect(result.current.state).toMatchObject({ target: null, error: 'Nothing the dashboard can name is at that spot. Click the part you want changed.' })

    inspect.mockResolvedValue(null)
    await act(() => result.current.setPin({ x: 2, y: 2 }))
    expect(result.current.state).toMatchObject({ target: null, error: null })
    expect(raise).not.toHaveBeenCalled()
  })

  it('keeps the box open with the reason when the request could not be stored', async () => {
    const { result, onRaised } = setup(vi.fn(async () => { throw new Error('Forbidden') }))
    act(() => result.current.open())
    await act(() => result.current.setPin({ x: 25, y: 37.5 }))
    await act(() => result.current.send('change it'))
    expect(result.current.state).toMatchObject({ phase: 'open', sending: false, closing: false, error: 'Forbidden' })
    expect(onRaised).not.toHaveBeenCalled()
  })

  it('ignores the answer about a pin that has since moved', async () => {
    const { result } = setup()
    act(() => result.current.open())
    let answerFirst: (snapshot: DashboardSnapshot) => void = () => {}
    inspect.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve }))
    let first: Promise<void> = Promise.resolve()
    act(() => { first = result.current.setPin({ x: 10, y: 10 }) })
    await act(() => result.current.setPin({ x: 25, y: 37.5 }))
    await act(async () => {
      answerFirst(page({ ...ELEMENT, selector: '#stale' }))
      await first
    })
    expect(result.current.state).toMatchObject({ pin: { x: 25, y: 37.5 }, target: { anchor: { selector: '#chart' } } })
  })
})
