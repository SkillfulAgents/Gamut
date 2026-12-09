// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardRequestView } from '@shared/lib/dashboard-requests/schema'
import { DASHBOARD_FINISHED_WORK_SHOWN_MS, useSeenDashboardWork } from './use-seen-dashboard-work'

function row(overrides: Partial<DashboardRequestView>): DashboardRequestView {
  return {
    id: 'r1', kind: 'mark', status: 'done', anchor: null, body: '', requester: null, mine: false, decidedBy: null,
    declineReason: null, sessionId: 's1', changed: { selector: '#chart', note: 'n', at: 100 }, createdAt: 0, closedAt: 200, ...overrides,
  }
}

function setTabVisible(visible: boolean) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (visible ? 'visible' : 'hidden') })
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
}

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  setTabVisible(true)
})
afterEach(() => vi.useRealTimers())

describe('useSeenDashboardWork', () => {
  it('shows finished work once: for a while to the person looking, then never again in this browser', () => {
    const done = row({})
    const { result, unmount } = renderHook(() => useSeenDashboardWork([done], true))
    expect(result.current(done)).toBe(false)
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1) })
    expect(result.current(done)).toBe(false)
    act(() => { vi.advanceTimersByTime(1) })
    expect(result.current(done)).toBe(true)
    unmount()
    // A later visit: it was shown, and is not shown again.
    expect(renderHook(() => useSeenDashboardWork([done], true)).result.current(done)).toBe(true)
  })

  it('never counts work that is waiting or still going', () => {
    const rows = [row({ id: 'p', kind: 'request', status: 'pending', changed: null, closedAt: null }), row({ id: 'w', status: 'approved', closedAt: null })]
    const { result } = renderHook(() => useSeenDashboardWork(rows, true))
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS * 3) })
    expect(rows.map(result.current)).toEqual([false, false])
  })

  it('shows the same row again when the agent marks another change on it', () => {
    const first = row({})
    const { result, rerender } = renderHook(({ rows }) => useSeenDashboardWork(rows, true), { initialProps: { rows: [first] } })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS) })
    expect(result.current(first)).toBe(true)
    const again = row({ changed: { selector: '#chart', note: 'more', at: 300 }, closedAt: 400 })
    rerender({ rows: [again] })
    expect(result.current(again)).toBe(false)
  })

  it('does not run its time while the dashboard is not in front of the person', () => {
    const done = row({})
    const { result, rerender } = renderHook(({ watching }) => useSeenDashboardWork([done], watching), { initialProps: { watching: false } })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS * 2) })
    expect(result.current(done)).toBe(false)

    rerender({ watching: true })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS / 2) })
    // The tab goes to the background part way: the time starts over when it comes back.
    setTabVisible(false)
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS) })
    expect(result.current(done)).toBe(false)
    setTabVisible(true)
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS) })
    expect(result.current(done)).toBe(true)
  })
})
