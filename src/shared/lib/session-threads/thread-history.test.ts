import { expect, it } from 'vitest'
import { mergeThreadHistory, agentComesLast, threadHistoryPage } from './thread-history'

it('keeps storage order through clock reversals and resolves ties consistently with the preview', () => {
  const human = [
    { time: '2026-12-16T10:01:00Z', id: 'first' },
    { time: '2026-12-16T10:00:00Z', id: 'second' },
  ]
  const agent = [{ time: '2026-12-16T10:00:00+00:00', id: 'answer' }]
  const combined = mergeThreadHistory(
    human,
    agent,
    (item) => item.time,
    (item) => item.time,
  )
  expect(combined.map((row) => row.id)).toEqual(['first', 'second', 'answer'])
  expect(agentComesLast(agent[0].time, human[1].time)).toBe(true)
  expect(human).toHaveLength(2)
  expect(agent).toHaveLength(1)
})

function page(human: number[], agent: number[], moreHuman: boolean, moreAgent: boolean) {
  const rows = (times: number[], prefix: string) => times.map(time => ({ id: prefix + time, time: new Date(time) }))
  const { rows: visible, earlier } = threadHistoryPage(
    rows(human, 'h'), rows(agent, 'a'), r => r.time, r => r.time, moreHuman, moreAgent,
  )
  return { visible: visible.map(row => row.id), earlier }
}

it('reveals only a contiguous suffix and loads whichever source runs out first', () => {
  expect(page([1, 4, 8], [5, 7], true, true)).toEqual({ visible: ['a5', 'a7', 'h8'], earlier: 'agent' })
  expect(page([1, 4, 8], [0, 3, 5, 7], true, false)).toEqual({
    visible: ['h1', 'a3', 'h4', 'a5', 'a7', 'h8'], earlier: 'teammate',
  })
  expect(page([1, 4, 8], [0, 3, 5, 7], false, false)).toEqual({
    visible: ['a0', 'h1', 'a3', 'h4', 'a5', 'a7', 'h8'], earlier: undefined,
  })
})

it('keeps the same suffix across ties, reversed clocks and empty pages', () => {
  expect(page([9, 5], [5], false, true)).toEqual({ visible: ['a5'], earlier: 'agent' })
  expect(page([9, 5], [3, 5], false, true)).toEqual({ visible: ['a3', 'h9', 'h5', 'a5'], earlier: 'agent' })
  expect(page([1], [], true, true)).toEqual({ visible: [], earlier: 'agent' })
  expect(page([1], [], true, false)).toEqual({ visible: ['h1'], earlier: 'teammate' })
  expect(page([], [1], false, false)).toEqual({ visible: ['a1'], earlier: undefined })
})
