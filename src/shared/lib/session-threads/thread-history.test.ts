import { expect, it } from 'vitest'
import { mergeThreadHistory, agentComesLast } from './thread-history'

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
