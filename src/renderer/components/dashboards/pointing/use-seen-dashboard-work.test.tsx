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

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('useSeenDashboardWork', () => {
  it('shows finished work for a few seconds, then hides it and tells the server how far this person has seen', () => {
    const done = row({})
    const onSeen = vi.fn()
    const { result } = renderHook(() => useSeenDashboardWork([done], 0, true, onSeen))
    expect(result.current(done)).toBe(false)
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1) })
    expect(result.current(done)).toBe(false)
    expect(onSeen).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(result.current(done)).toBe(true)
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(200)
  })

  it('does not show what the account has already seen, on this device or another', () => {
    const done = row({})
    const onSeen = vi.fn()
    const { result } = renderHook(() => useSeenDashboardWork([done], 200, true, onSeen))
    expect(result.current(done)).toBe(true)
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS * 2) })
    expect(onSeen).not.toHaveBeenCalled()
  })

  it('never counts work that is waiting or still going', () => {
    const rows = [row({ id: 'p', kind: 'request', status: 'pending', changed: null, closedAt: null }), row({ id: 'w', status: 'approved', closedAt: null })]
    const onSeen = vi.fn()
    const { result } = renderHook(() => useSeenDashboardWork(rows, 0, true, onSeen))
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS * 3) })
    expect(rows.map(result.current)).toEqual([false, false])
    expect(onSeen).not.toHaveBeenCalled()
  })

  it('shows the same row again when the agent marks another change on it', () => {
    const first = row({})
    const onSeen = vi.fn()
    const { result, rerender } = renderHook(({ rows }) => useSeenDashboardWork(rows, 0, true, onSeen), { initialProps: { rows: [first] } })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS) })
    expect(result.current(first)).toBe(true)
    const again = row({ changed: { selector: '#chart', note: 'more', at: 300 }, closedAt: 400 })
    rerender({ rows: [again] })
    expect(result.current(again)).toBe(false)
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS) })
    expect(onSeen).toHaveBeenLastCalledWith(400)
  })

  it('waits for the dashboard to be open, and gives work that ends meanwhile its full time', () => {
    const first = row({})
    const onSeen = vi.fn()
    const { result, rerender } = renderHook(({ rows, open }) => useSeenDashboardWork(rows, 0, open, onSeen), { initialProps: { rows: [first], open: false } })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS * 2) })
    expect(result.current(first)).toBe(false)

    rerender({ rows: [first], open: true })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS / 2) })
    const second = row({ id: 'r2', changed: { selector: '#b', note: 'n', at: 500 }, closedAt: 600 })
    rerender({ rows: [first, second], open: true })
    act(() => { vi.advanceTimersByTime(DASHBOARD_FINISHED_WORK_SHOWN_MS - 1) })
    expect(result.current(second)).toBe(false)
    act(() => { vi.advanceTimersByTime(1) })
    expect([first, second].map(result.current)).toEqual([true, true])
    expect(onSeen).toHaveBeenCalledExactlyOnceWith(600)
  })
})
