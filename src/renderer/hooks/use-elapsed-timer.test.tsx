// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useElapsedTimer } from './use-elapsed-timer'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('ticks every second when rerenders recreate the start date', () => {
  vi.useFakeTimers()
  const startedAt = Date.now()
  const { result, rerender } = renderHook(() => useElapsedTimer(new Date(startedAt)))

  expect(result.current).toBe('0s')
  for (const elapsed of ['1s', '2s', '3s']) {
    act(() => vi.advanceTimersByTime(500))
    rerender()
    act(() => vi.advanceTimersByTime(500))
    expect(result.current).toBe(elapsed)
  }
})
