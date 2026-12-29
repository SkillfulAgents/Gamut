import { describe, expect, it } from 'vitest'
import type { ListedLiveActivityAgent } from './live-activity-agents'
import { FollowedResults, OPENED_TRUST_MS, RESULT_GRACE_MS, RESULT_HOLD_MS } from './live-activity-results'

function agent(slug: string, sessions: { live?: string[]; unread?: string[] } | null, extra: Partial<ListedLiveActivityAgent> = {}): ListedLiveActivityAgent {
  const { live = [], unread = [] } = sessions ?? {}
  const named = (ids: string[]) => ids.map((id) => ({ id, name: `${id} name` }))
  return {
    slug, name: slug, avatar: null, sessionId: (live[0] ?? unread[0]) ?? null, sessionName: null,
    status: live.length > 0 ? 'working' : 'done',
    hasUnread: unread.length > 0,
    sessions: sessions && { live: named(live), unread: named(unread) },
    ...extra,
  }
}

/** Updates in turn, each at its time, and says which agents are listed and which hold the activity. */
function follow() {
  const results = new FollowedResults()
  return {
    results,
    at: (now: number, agents: ListedLiveActivityAgent[], isUp = true) =>
      results.update(agents, now, isUp).map((a) => `${a.slug}${a.fresh ? `:${a.sessionId}` : ''}`),
  }
}

describe('FollowedResults', () => {
  it('holds a result from a session it saw working until it is read', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    expect(t.at(1_000, [agent('a', { unread: ['s'] })])).toEqual(['a:s'])
    expect(t.at(10 * 60_000, [agent('a', { unread: ['s'] })])).toEqual(['a:s'])
    expect(t.at(10 * 60_000 + 1, [agent('a', {})])).toEqual([])
    expect(t.results.agentSlugs().size).toBe(0)
  })

  it('does not hold an unread result it did not see being made, in the same agent or another', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['new'], unread: ['old'] }), agent('b', { unread: ['old'] })])
    expect(t.at(1_000, [agent('a', { unread: ['old', 'new'] }), agent('b', { unread: ['old'] })])).toEqual(['a:new', 'b'])
    // The new one is read; the old one is only listed.
    expect(t.at(2_000, [agent('a', { unread: ['old'] }), agent('b', { unread: ['old'] })])).toEqual(['a', 'b'])
  })

  it('waits for the result to appear, and lets go when none does', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    expect(t.at(1_000, [agent('a', {})])).toEqual(['a:s'])
    expect(t.at(1_000 + RESULT_GRACE_MS - 1, [agent('a', {})])).toEqual(['a:s'])
    expect(t.at(1_000 + RESULT_GRACE_MS, [agent('a', {})])).toEqual([])
  })

  it('lets go at once of a result read within the wait', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    t.at(1_000, [agent('a', { unread: ['s'] })])
    expect(t.at(2_000, [agent('a', {})])).toEqual([])
  })

  it('lets go of a result that was written and is not unread, without waiting for one', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    expect(t.at(1_000, [agent('a', {})])).toEqual(['a:s'])
    t.results.written('s')
    expect(t.at(2_000, [agent('a', {})])).toEqual([])
  })

  it('holds a result that was written and is unread', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    t.at(1_000, [agent('a', {})])
    t.results.written('s')
    expect(t.at(2_000, [agent('a', { unread: ['s'] })])).toEqual(['a:s'])
  })

  describe('when the person opens a session', () => {
    it('lets go of its result before the API says it is read, or that it is there at all', () => {
      const t = follow()
      t.at(0, [agent('read', { live: ['r'] }), agent('awaited', { live: ['w'] })])
      expect(t.at(1_000, [agent('read', { unread: ['r'] }), agent('awaited', {})])).toEqual(['read:r', 'awaited:w'])
      t.results.opened('r', 1_500)
      expect(t.at(1_500, [agent('read', { unread: ['r'] }), agent('awaited', {})])).toEqual(['awaited:w'])
      t.results.opened('w', 1_600)
      expect(t.at(1_600, [agent('read', { unread: ['r'] }), agent('awaited', {})])).toEqual([])
      // Its result comes in while the window is on it.
      expect(t.at(3_000, [agent('awaited', { unread: ['w'] })])).toEqual([])
    })

    it('goes on with the agent’s other results', () => {
      const results = new FollowedResults()
      const rows = (now: number, unread: string[]) =>
        results.update([agent('a', { unread })], now, true).map((a) => [a.sessionId, a.sessionName, a.fresh])
      results.update([agent('a', { live: ['s1', 's2'] })], 0, true)
      results.opened('s1', 1_000)
      expect(rows(1_000, ['s1', 's2', 'old'])).toEqual([['s2', 's2 name', true]])
      results.opened('s2', 2_000)
      expect(rows(2_000, ['s1', 's2', 'old'])).toEqual([['old', 'old name', undefined]])
    })

    it('leaves an agent that works on, and holds the result it then finishes with', () => {
      const t = follow()
      t.at(0, [agent('a', { live: ['s'] })])
      t.results.opened('s', 1_000)
      expect(t.at(1_000, [agent('a', { live: ['s'] })])).toEqual(['a'])
      expect(t.at(2_000, [agent('a', { unread: ['s'] })])).toEqual(['a:s'])
    })

    it('lists a result again that was not marked read after all, as an old one', () => {
      const t = follow()
      t.at(0, [agent('a', { live: ['s'] })])
      t.at(1_000, [agent('a', { unread: ['s'] })])
      t.results.opened('s', 2_000)
      expect(t.at(2_000 + OPENED_TRUST_MS - 1, [agent('a', { unread: ['s'] })])).toEqual([])
      expect(t.at(2_000 + OPENED_TRUST_MS, [agent('a', { unread: ['s'] })])).toEqual(['a'])
    })
  })

  it('lets go of a result left unread for an hour, which stays listed as an old one', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    t.at(1_000, [agent('a', { unread: ['s'] })])
    expect(t.at(1_000 + RESULT_HOLD_MS - 1, [agent('a', { unread: ['s'] })])).toEqual(['a:s'])
    expect(t.at(1_000 + RESULT_HOLD_MS, [agent('a', { unread: ['s'] })])).toEqual(['a'])
  })

  it('follows every session of an agent, and opens the one that finished last', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s1', 's2'] })])
    t.at(1_000, [agent('a', { live: ['s2'], unread: ['s1'] })])
    expect(t.at(2_000, [agent('a', { unread: ['s1', 's2'] })])).toEqual(['a:s2'])
    expect(t.at(3_000, [agent('a', { unread: ['s1'] })])).toEqual(['a:s1'])
  })

  it('starts over with a session that works again', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    t.at(1_000, [agent('a', { unread: ['s'] })])
    t.at(RESULT_HOLD_MS, [agent('a', { live: ['s'] })])
    expect(t.at(RESULT_HOLD_MS + 5_000, [agent('a', {})])).toEqual(['a:s'])
  })

  it('never brings the activity up for a result: one that finished while it was not up is an old one', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })], false)
    expect(t.at(1_000, [agent('a', { unread: ['s'] })], false)).toEqual(['a'])
    expect(t.at(2_000, [agent('a', { unread: ['s'] })])).toEqual(['a'])
  })

  it('goes by the agent’s own flag while its sessions cannot be read', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    t.at(1_000, [agent('a', null, { status: 'working' })])
    expect(t.at(2_000, [agent('a', null, { hasUnread: true })])).toEqual(['a:s'])
    expect(t.at(3_000, [agent('a', null)])).toEqual([])
  })

  it('still lists an unread result in a session the listing leaves out, such as a scheduled run', () => {
    expect(follow().at(0, [agent('a', {}, { hasUnread: true })])).toEqual(['a'])
  })

  it('forgets an agent that is gone', () => {
    const t = follow()
    t.at(0, [agent('a', { live: ['s'] })])
    t.at(1_000, [])
    expect(t.results.agentSlugs().size).toBe(0)
  })
})
