import { expect, it } from 'vitest'
import { PointerBatch } from './pointer-batch'
import { type DashboardPointerEvent, DASHBOARD_POINTER_IDLE_MS } from './pointer-schema'

function point(i: number, fx = 0.1): DashboardPointerEvent {
  return {
    kind: 'position',
    tabId: 'tab-test-' + i,
    sender: { id: String(i), name: 'Sam', avatarColor: 'tonal-blue' },
    anchor: { selector: '#price', fx, fy: 0, route: '/' },
  }
}

it('keeps eight stable arrows per recipient even when 100 teammates move, and only their latest positions', () => {
  const queue = new PointerBatch()
  for (const x of [0.1, 0.2, 0.9]) for (let i = 0; i < 100; i++) queue.push(point(i, x), 0)
  const batch = queue.take()
  expect(batch.map((p) => p.sender.id)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7'])
  expect(batch.every((p) => p.anchor?.fx === 0.9)).toBe(true)
  expect(queue.take()).toEqual([])
  queue.push(point(99), DASHBOARD_POINTER_IDLE_MS + 1)
  expect(queue.take().map((p) => p.anchor?.fx)).toEqual([undefined, 0.1])
})

it('prioritizes a look even in a full room, clears its victim and never replays stale movement', () => {
  const queue = new PointerBatch()
  for (let i = 0; i < 8; i++) queue.push(point(i), 0)
  queue.take()
  const look = { ...point(9), kind: 'look' as const, anchor: point(9).anchor! }
  queue.push(look, 100)
  queue.push(point(9, 0.7), 120)
  expect(queue.take()).toEqual([{ ...point(0), anchor: null }, look, point(9, 0.7)])
  queue.push({ ...point(9), kind: 'position', anchor: null }, 130)
  expect(queue.take()[0].anchor).toBeNull()
})

it('bounds what waits for a slow receiver however many people call for a look', () => {
  const queue = new PointerBatch()
  for (let i = 0; i < 1000; i++) queue.push({ ...point(i), kind: 'look', anchor: point(i).anchor! }, i)
  expect(queue.take().length).toBeLessThanOrEqual(16)
})

it('keeps one arrow per person, at the tab that spoke last, and ignores a "left" from a tab that no longer has it', () => {
  const queue = new PointerBatch()
  const [first, second] = [1, 2].map((tab) => ({ ...point(tab, tab / 10), sender: point(0).sender }))
  queue.push(first, 0)
  queue.push(second, 10)
  expect(queue.take()).toEqual([second])
  const left = (tab: DashboardPointerEvent): DashboardPointerEvent => ({ kind: 'position', tabId: tab.tabId, sender: tab.sender, anchor: null })
  expect(queue.push(left(first), 20)).toBe(false)
  expect(queue.take()).toEqual([])
  queue.push(left(second), 30)
  expect(queue.take()).toEqual([left(second)])
})

it('keeps a short-lived look and its clear when the pointer leaves before the next flush', () => {
  const queue = new PointerBatch()
  const look = { ...point(1), kind: 'look' as const, anchor: point(1).anchor! }
  const clear = { ...point(1), kind: 'position' as const, anchor: null }
  queue.push(look, 0)
  queue.push(clear, 20)
  expect(queue.take()).toEqual([look, clear])
  expect(queue.take()).toEqual([])
})
