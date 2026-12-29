import { describe, expect, it } from 'vitest'
import { liveActivityAttributes } from './live-activity-links'
import { buildLiveActivityState, type LiveActivityAgentInput } from './live-activity-state'

function agent(slug: string, status: LiveActivityAgentInput['status'], extra: Partial<LiveActivityAgentInput> = {}): LiveActivityAgentInput {
  return { slug, name: slug.toUpperCase(), avatar: { color: 'tonal-blue', shape: 'circle' }, status, sessionId: `${slug}-s`, sessionName: `${slug} task`, ...extra }
}

describe('buildLiveActivityState', () => {
  it('is null with nothing to show, so the activity ends', () => {
    expect(buildLiveActivityState([], 'superagent')).toBeNull()
  })

  it('is null when every agent finished earlier: old unread results do not hold the menu bar', () => {
    expect(buildLiveActivityState([agent('a', 'done'), agent('b', 'done')], 'superagent')).toBeNull()
  })

  it('stays for a result that just came in, listed ahead of older ones', () => {
    const state = buildLiveActivityState([agent('old', 'done'), agent('new', 'done', { fresh: true })], 'superagent')
    expect(state?.agents.map((a) => a.id)).toEqual(['new', 'old'])
    expect(state?.agents[0]).not.toHaveProperty('fresh')
  })

  it('lists finished agents while another is working', () => {
    const state = buildLiveActivityState([agent('a', 'done'), agent('b', 'working')], 'superagent')
    expect(state?.agents.map((a) => [a.id, a.status])).toEqual([['b', 'working'], ['a', 'done']])
  })

  it('puts agents waiting for input first, then working, then finished, keeping the given order within each', () => {
    const state = buildLiveActivityState(
      [agent('a', 'done'), agent('b', 'working'), agent('c', 'needsInput'), agent('d', 'working')],
      'superagent',
    )
    expect(state?.agents.map((a) => a.id)).toEqual(['c', 'b', 'd', 'a'])
  })

  it('caps the rows and counts the rest', () => {
    const state = buildLiveActivityState(
      ['a', 'b', 'c', 'd', 'e'].map((slug) => agent(slug, 'working')),
      'superagent',
      3,
    )
    expect(state?.agents).toHaveLength(3)
    expect(state?.moreCount).toBe(2)
  })

  it('never caps away an agent waiting for input', () => {
    const state = buildLiveActivityState(
      [agent('a', 'working'), agent('b', 'working'), agent('c', 'needsInput')],
      'superagent',
      1,
    )
    expect(state?.agents.map((a) => a.id)).toEqual(['c'])
  })

  it('links a row to its session, or to the agent when there is none', () => {
    const state = buildLiveActivityState(
      [agent('my agent', 'working', { sessionId: 's/1' }), agent('b', 'done', { sessionId: null })],
      'superagent-dev',
    )
    expect(state?.agents[0].url).toBe('superagent-dev://agent/my%20agent/sessions/s%2F1')
    expect(state?.agents[1].url).toBe('superagent-dev://agent/b')
  })

  it('falls back to a status line and a grey circle', () => {
    const state = buildLiveActivityState([agent('a', 'needsInput', { sessionName: null, avatar: null })], 'superagent')
    expect(state?.agents[0]).toMatchObject({ detail: 'Needs your input', color: 'tonal-grey', shape: 'circle' })
  })

  it('clips long names and details', () => {
    const state = buildLiveActivityState([agent('a', 'working', { name: 'n'.repeat(80), sessionName: 'd'.repeat(200) })], 'superagent')
    expect(state?.agents[0].name).toHaveLength(40)
    expect(state?.agents[0].detail).toHaveLength(60)
  })

  it('never sends half an emoji, cut here or already in the name', () => {
    const state = buildLiveActivityState(
      [agent('a', 'working', { name: 'broken \uD83D', sessionName: `${'d'.repeat(58)}😀 and more` })],
      'superagent',
    )
    expect(state?.agents[0].detail).toBe(`${'d'.repeat(58)}…`)
    expect(JSON.stringify(state)).not.toMatch(/\\ud[89a-f]/i)
  })

  it('stays well inside the 4 KB ActivityKit allows, at the row cap with long text', () => {
    const agents = Array.from({ length: 20 }, (_, i) =>
      agent(`agent-with-a-long-slug-${i}`, 'working', { name: 'n'.repeat(80), sessionName: 'd'.repeat(200), sessionId: 'x'.repeat(36) }),
    )
    const payload = JSON.stringify({ attributes: liveActivityAttributes('superagent'), state: buildLiveActivityState(agents, 'superagent') })
    expect(new TextEncoder().encode(payload).length).toBeLessThan(3000)
  })
})
