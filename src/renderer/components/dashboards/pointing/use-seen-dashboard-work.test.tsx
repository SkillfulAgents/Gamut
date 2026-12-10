// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardRequestView } from '@shared/lib/dashboard-requests/schema'
import { DASHBOARD_FINISHED_WORK_SHOWN_MS, dashboardWorkFinishedAt, useSeenDashboardWork } from './use-seen-dashboard-work'

function row(overrides: Partial<DashboardRequestView>): DashboardRequestView {
  return {
    id: 'r1', kind: 'mark', status: 'done', anchor: null, body: '', requester: null, mine: false, decidedBy: null,
    declineReason: null, sessionId: 's1', changed: { selector: '#chart', note: 'n', at: 100 }, createdAt: 0, closedAt: 200, ...overrides,
  }
}

interface Props { seenThrough?: number; drawnThrough?: number; drawnKey?: string; running?: boolean }
function setup(initial: Props = {}) {
  const onSeen = vi.fn()
  const view = renderHook(
    ({ seenThrough = 0, drawnThrough = 0, drawnKey, running = true }: Props) => useSeenDashboardWork({
      seenThrough, drawn: { through: drawnThrough, key: drawnKey ?? (drawnThrough ? 'r1' : '') }, running, onSeen,
    }),
    { initialProps: initial },
  )
  return { ...view, onSeen }
}
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('useSeenDashboardWork', () => {
  it('counts a row as finished when its work ended, and a later mark on it as later work', () => {
    expect(dashboardWorkFinishedAt(row({}))).toBe(200)
    expect(dashboardWorkFinishedAt(row({ changed: { selector: '#a', note: 'n', at: 300 }, closedAt: null }))).toBe(300)
    expect(dashboardWorkFinishedAt(row({ changed: null, closedAt: null }))).toBe(0)
  })

  it('shows drawn finished work for a few seconds, then hides it and reports how far this person has seen', () => {
    const done = row({})
    const { result, onSeen } = setup({ drawnThrough: 200 })
    expect(result.current.seen(done)).toBe(false)
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1)
    expect(result.current.seen(done)).toBe(false)
    expect(onSeen).not.toHaveBeenCalled()
    wait(1)
    expect(result.current.seen(done)).toBe(true)
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(200)
  })

  it('does not show what the account has already seen, on this device or another', () => {
    const { result, onSeen } = setup({ seenThrough: 200, drawnThrough: 200 })
    expect(result.current.seen(row({}))).toBe(true)
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS * 2)
    expect(onSeen).not.toHaveBeenCalled()
  })

  it('never hides work that is waiting or still going', () => {
    const { result } = setup({ seenThrough: 10_000 })
    expect(result.current.seen(row({ kind: 'request', status: 'pending', changed: null, closedAt: null }))).toBe(false)
    expect(result.current.seen(row({ status: 'approved', closedAt: null }))).toBe(false)
  })

  it('does not run while nothing finished is drawn: a frame still loading, an element on another page', () => {
    const done = row({})
    const { result, rerender, onSeen } = setup({ drawnThrough: 0 })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS * 3)
    expect(result.current.seen(done)).toBe(false)
    expect(onSeen).not.toHaveBeenCalled()
    // It is drawn: only now does its time start, in full.
    rerender({ drawnThrough: 200 })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1)
    expect(result.current.seen(done)).toBe(false)
    wait(1)
    expect(result.current.seen(done)).toBe(true)
  })

  it('holds while it is not running (being read, or the frame reloading) and starts over in full after', () => {
    const done = row({})
    const { result, rerender, onSeen } = setup({ drawnThrough: 200 })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1)
    rerender({ drawnThrough: 200, running: false })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS * 5)
    expect(result.current.seen(done)).toBe(false)
    rerender({ drawnThrough: 200, running: true })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1)
    expect(onSeen).not.toHaveBeenCalled()
    wait(1)
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(200)
  })

  it('says each time the few seconds start, so what is easing out starts again with them', () => {
    const { result, rerender } = setup({ drawnThrough: 0 })
    const idle = result.current.showing
    rerender({ drawnThrough: 200 })
    const first = result.current.showing
    expect(first).not.toBe(idle)
    // Newer work is drawn part way through: both get the full time, together.
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS / 2)
    rerender({ drawnThrough: 600, drawnKey: 'r1 r2' })
    const second = result.current.showing
    expect(second).not.toBe(first)
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1)
    expect(result.current.seen(row({}))).toBe(false)
    wait(1)
    expect(result.current.seen(row({}))).toBe(true)
    expect(result.current.seen(row({ id: 'r2', changed: { selector: '#b', note: 'n', at: 500 }, closedAt: 600 }))).toBe(true)
    // Nothing left to show: it does not start again.
    expect(result.current.showing).toBe(second)
  })

  it('starts over when another piece comes onto the screen, though nothing newer ended: it gets the full time too', () => {
    const { result, rerender, onSeen } = setup({ drawnThrough: 600, drawnKey: 'b' })
    const first = result.current.showing
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1000)
    // An older pin scrolls into view with a second to go.
    rerender({ drawnThrough: 600, drawnKey: 'a b' })
    expect(result.current.showing).not.toBe(first)
    wait(1000)
    expect(onSeen).not.toHaveBeenCalled()
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1000)
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(600)
  })

  it('does not start over when a piece leaves the screen: something moving in and out cannot keep the rest forever', () => {
    const { result, rerender, onSeen } = setup({ drawnThrough: 600, drawnKey: 'a b' })
    const first = result.current.showing
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1000)
    // The older piece scrolls away with a second to go.
    rerender({ drawnThrough: 600, drawnKey: 'b' })
    expect(result.current.showing).toBe(first)
    wait(1000)
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(600)
  })

  it('reports only what is still on screen when the time is up', () => {
    const { rerender, onSeen } = setup({ drawnThrough: 600, drawnKey: 'a b' })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS / 2)
    // The newest piece leaves: it was not shown for its full time, so it is not counted.
    rerender({ drawnThrough: 200, drawnKey: 'a' })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS / 2)
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(200)
  })

  it('shows the same row again when the agent marks another change on it', () => {
    const { result, rerender, onSeen } = setup({ drawnThrough: 200 })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS)
    const again = row({ changed: { selector: '#chart', note: 'more', at: 300 }, closedAt: 400 })
    expect(result.current.seen(again)).toBe(false)
    rerender({ drawnThrough: 400 })
    wait(DASHBOARD_FINISHED_WORK_SHOWN_MS)
    expect(onSeen).toHaveBeenLastCalledWith(400)
  })
})
