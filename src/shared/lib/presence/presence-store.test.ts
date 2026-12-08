import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backgroundSettled } from '@shared/lib/background'
import { agentFeedChannel, globalFeed } from '@shared/lib/notifications/global-feed'
import { PRESENCE_ENTRIES_PER_PERSON_MAX, PRESENCE_HEARTBEAT_MS, PRESENCE_MIN_RENEW_MS, PRESENCE_RECORD_MAX, PRESENCE_TTL_MS, type PresencePlace } from './presence-schema'
import { announcePresenceChanged, readPresence, reportPresence, signalPresenceReportDropped } from './presence-store'

vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
const captureMessage = vi.hoisted(() => vi.fn())
vi.mock('@shared/lib/error-reporting', () => ({ captureMessage }))

const T0 = Date.parse('2026-12-07T12:00:00Z')
const session = (sessionId: string): PresencePlace => ({ kind: 'session', sessionId })
const here = (userId: string, tabId: string, place: PresencePlace) => reportPresence('agent-a', userId, { state: 'here', tabId: `tab-${tabId}-0000`, place })
const left = (userId: string, tabId: string) => reportPresence('agent-a', userId, { state: 'left', tabId: `tab-${tabId}-0000` })
/** Who is where, as "user@place", sorted. */
const present = async (agentSlug = 'agent-a') =>
  ((await readPresence([agentSlug])).get(agentSlug) ?? []).map(p => `${p.userId}@${p.place.kind === 'session' ? p.place.sessionId : p.place.kind}`).sort()

beforeEach(() => {
  // The store and the default LocalAppState backend both read Date.now().
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('presence store', () => {
  it('shows a person in the place they reported, and says the roster changed', async () => {
    expect(await here('sam', '1', session('s1'))).toEqual({ changed: true, dropped: false })
    expect(await present()).toEqual(['sam@s1'])
  })

  it('keeps agents apart', async () => {
    await here('sam', '1', session('s1'))
    expect(await present('agent-b')).toEqual([])
  })

  it('renews without saying anything changed', async () => {
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS)
    expect(await here('sam', '1', session('s1'))).toEqual({ changed: false, dropped: false })
    // Renewed at 30 s, so still here at 30 s + 74 s.
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS + PRESENCE_TTL_MS - 1000)
    expect(await present()).toEqual(['sam@s1'])
  })

  it('does not write a renewal that comes right after the last one', async () => {
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_MIN_RENEW_MS - 1)
    await here('sam', '1', session('s1'))
    // Not renewed: the entry still runs out 75 s after the first report.
    vi.setSystemTime(T0 + PRESENCE_TTL_MS)
    expect(await present()).toEqual([])
  })

  it('stops showing a person whose tab stopped reporting, by the clock', async () => {
    await here('sam', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_TTL_MS - 1)
    expect(await present()).toEqual(['sam@s1'])
    vi.setSystemTime(T0 + PRESENCE_TTL_MS)
    expect(await present()).toEqual([])
  })

  it('says the roster changed when a report finds someone else\'s entry run out', async () => {
    await here('sam', '1', session('s1'))
    await here('maya', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_HEARTBEAT_MS)
    await here('maya', '1', session('s1'))
    vi.setSystemTime(T0 + PRESENCE_TTL_MS)
    // Maya's renewal is what notices that Sam's laptop closed.
    expect(await here('maya', '1', session('s1'))).toEqual({ changed: true, dropped: false })
    expect(await present()).toEqual(['maya@s1'])
  })

  it('counts a person once per place however many tabs they have there', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '2', session('s1'))).toEqual({ changed: false, dropped: false })
    expect(await present()).toEqual(['sam@s1'])
  })

  it('keeps a person here until their last tab leaves', async () => {
    await here('sam', '1', session('s1'))
    await here('sam', '2', session('s1'))
    expect(await left('sam', '1')).toEqual({ changed: false, dropped: false })
    expect(await present()).toEqual(['sam@s1'])
    expect(await left('sam', '2')).toEqual({ changed: true, dropped: false })
    expect(await present()).toEqual([])
  })

  it('shows a person in two places when their tabs are in two places', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '2', { kind: 'dashboard', dashboardSlug: 'revenue' })).toEqual({ changed: true, dropped: false })
    expect(await present()).toEqual(['sam@dashboard', 'sam@s1'])
  })

  it('moves a tab from one place to another', async () => {
    await here('sam', '1', session('s1'))
    expect(await here('sam', '1', { kind: 'dashboard', dashboardSlug: 'revenue' })).toEqual({ changed: true, dropped: false })
    expect(await present()).toEqual(['sam@dashboard'])
  })

  it('ignores "left" from a tab that was never here, and from another person\'s tab id', async () => {
    await here('sam', '1', session('s1'))
    expect(await left('sam', '9')).toEqual({ changed: false, dropped: false })
    expect(await left('maya', '1')).toEqual({ changed: false, dropped: false })
    expect(await present()).toEqual(['sam@s1'])
  })

  it('drops a report once the record is full, without failing, and says it was dropped', async () => {
    for (let i = 0; i < PRESENCE_RECORD_MAX; i++) await here(`user-${i}`, '1', session('s1'))
    expect(await here('one-too-many', '1', session('s1'))).toEqual({ changed: false, dropped: true })
    expect(await present()).toHaveLength(PRESENCE_RECORD_MAX)
    // Someone already in the record still renews.
    expect(await here('user-0', '1', session('s2'))).toEqual({ changed: true, dropped: false })
  })

  it('does not let one person fill the record and hide everyone else', async () => {
    // A Viewer posting a new tab id every time: the tab id is theirs to choose.
    for (let i = 0; i < PRESENCE_RECORD_MAX; i++) {
      expect((await here('flood', `${i}`, session(`s${i}`))).dropped).toBe(false)
    }
    expect((await present()).filter(entry => entry.startsWith('flood@'))).toHaveLength(PRESENCE_ENTRIES_PER_PERSON_MAX)
    expect(await here('maya', '1', session('s1'))).toEqual({ changed: true, dropped: false })
    expect(await present()).toContain('maya@s1')
  })

  it('replaces a person\'s own entry that runs out soonest when they are at their bound', async () => {
    for (let i = 0; i < PRESENCE_ENTRIES_PER_PERSON_MAX; i++) {
      vi.setSystemTime(T0 + i * 1000)
      await here('sam', `${i}`, session(`s${i}`))
    }
    await here('maya', '1', session('s0'))
    // Tab 0 is renewed, so tab 1 is now the one that runs out soonest.
    vi.setSystemTime(T0 + PRESENCE_MIN_RENEW_MS + 1000)
    await here('sam', '0', session('s0'))
    await here('sam', 'new', session('s-new'))
    const sams = (await present()).filter(entry => entry.startsWith('sam@'))
    expect(sams).toHaveLength(PRESENCE_ENTRIES_PER_PERSON_MAX)
    expect(sams).toContain('sam@s-new')
    expect(sams).toContain('sam@s0')
    expect(sams).not.toContain('sam@s1')
    // Nobody else's entry is touched.
    expect(await present()).toContain('maya@s0')
  })

  it('signals a dropped report with the agent and the reason, and nothing about who', () => {
    signalPresenceReportDropped('agent-a', 'record-full')
    expect(captureMessage).toHaveBeenCalledWith('Presence report dropped: record-full', {
      level: 'warning',
      tags: { service: 'presence', operation: 'report', reason: 'record-full', agentSlug: 'agent-a' },
    })
  })

  it('loses no report when two land at once', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => here(`user-${i}`, '1', session('s1'))))
    expect(await present()).toHaveLength(20)
  })

  it('reads several agents at once', async () => {
    await here('sam', '1', session('s1'))
    await reportPresence('agent-b', 'maya', { state: 'here', tabId: 'tab-1-0000', place: session('s9') })
    const read = await readPresence(['agent-a', 'agent-b', 'agent-c'])
    expect([...read.keys()]).toEqual(['agent-a', 'agent-b', 'agent-c'])
    expect(read.get('agent-b')).toEqual([{ userId: 'maya', place: session('s9') }])
    expect(read.get('agent-c')).toEqual([])
  })

  it('announces a change on the agent\'s feed channel, as a hint with no names', async () => {
    const seen: unknown[] = []
    const subscription = await globalFeed.subscribe([agentFeedChannel('agent-a')], event => seen.push(event))
    announcePresenceChanged('agent-a')
    await backgroundSettled()
    expect(seen).toEqual([{ type: 'agent_presence_changed', agentSlug: 'agent-a' }])
    await subscription.unsubscribe()
  })
})
