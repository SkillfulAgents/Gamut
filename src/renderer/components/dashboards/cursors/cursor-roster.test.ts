import { describe, expect, it } from 'vitest'
import {
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_IDLE_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_MAX_PER_PERSON,
  type DashboardPointerAnchor,
  type DashboardPointerEvent,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import {
  applyPointerEvent,
  cursorsToDraw,
  EMPTY_CURSOR_ROSTER,
  LOOK_RING_MS,
  looksToDraw,
  MAX_DRAWN_CURSORS,
  nextRosterChangeAt,
  pruneCursorRoster,
  type CursorRoster,
} from './cursor-roster'

const OWN_TAB = 'own-tab-0001'
const at = (fx: number, selector = '#chart'): DashboardPointerAnchor => ({ selector, fx, fy: 0.5, route: '/' })
const sam = { id: 'sam', name: 'Sam Rivera', avatarColor: 'tonal-green' as const }
const position = (anchor: DashboardPointerAnchor | null, over: { id?: string; tabId?: string } = {}): DashboardPointerEvent => ({
  kind: 'position', sender: { ...sam, id: over.id ?? sam.id }, tabId: over.tabId ?? 'sam-tab-0001', anchor,
})
const look = (anchor: DashboardPointerAnchor): DashboardPointerEvent => ({ kind: 'look', sender: sam, tabId: 'sam-tab-0001', anchor })
/** Folds `[time, event]` pairs from an empty roster. */
function fold(steps: Array<[number, DashboardPointerEvent]>, from: CursorRoster = EMPTY_CURSOR_ROSTER): CursorRoster {
  return steps.reduce((roster, [now, event]) => applyPointerEvent(roster, event, now, OWN_TAB), from)
}

describe('cursor roster', () => {
  it('draws one cursor per person and tab, at its latest position', () => {
    const roster = fold([
      [0, position(at(0.1))],
      [100, position(at(0.2))],
      [100, position(at(0.7), { tabId: 'sam-tab-0002' })],
      [100, position(at(0.9), { id: 'priya' })],
    ])
    const drawn = cursorsToDraw(roster, 200)
    expect(drawn.map(cursor => [cursor.key, cursor.anchor.fx])).toEqual([
      ['priya:sam-tab-0001', 0.9],
      ['sam:sam-tab-0001', 0.2],
      ['sam:sam-tab-0002', 0.7],
    ])
  })

  it("never draws this tab's own reports, but draws the same person's other tab", () => {
    const roster = fold([
      [0, position(at(0.1), { tabId: OWN_TAB })],
      [0, position(at(0.2), { tabId: 'other-tab-01' })],
    ])
    expect(cursorsToDraw(roster, 0).map(cursor => cursor.key)).toEqual(['sam:other-tab-01'])
  })

  it('removes a cursor whose pointer left', () => {
    const roster = fold([[0, position(at(0.1))], [50, position(null)]])
    expect(cursorsToDraw(roster, 50)).toEqual([])
    // "Left" for a cursor that was never here changes nothing.
    expect(applyPointerEvent(EMPTY_CURSOR_ROSTER, position(null), 0, OWN_TAB)).toBe(EMPTY_CURSOR_ROSTER)
  })

  it('forgets a cursor nothing has been heard of, and keeps one whose keepalive arrives', () => {
    const quiet = fold([[0, position(at(0.1))]])
    expect(cursorsToDraw(quiet, DASHBOARD_POINTER_EXPIRY_MS - 1)).toHaveLength(1)
    expect(cursorsToDraw(quiet, DASHBOARD_POINTER_EXPIRY_MS)).toEqual([])
    expect(pruneCursorRoster(quiet, DASHBOARD_POINTER_EXPIRY_MS).cursors.size).toBe(0)
    expect(pruneCursorRoster(quiet, DASHBOARD_POINTER_EXPIRY_MS - 1)).toBe(quiet)

    const kept = fold([[0, position(at(0.1))], [20_000, position(at(0.1))], [40_000, position(at(0.1))]])
    expect(cursorsToDraw(kept, DASHBOARD_POINTER_EXPIRY_MS + 10_000)).toHaveLength(1)
  })

  it('marks a cursor idle when it has not moved, a keepalive not counting as a move', () => {
    const moving = fold([[0, position(at(0.1))]])
    expect(cursorsToDraw(moving, DASHBOARD_POINTER_IDLE_MS - 1)[0].idle).toBe(false)
    expect(cursorsToDraw(moving, DASHBOARD_POINTER_IDLE_MS)[0].idle).toBe(true)

    const resting = fold([[0, position(at(0.1))], [20_000, position(at(0.1))]])
    expect(cursorsToDraw(resting, 20_001)[0].idle).toBe(true)

    const movedAgain = fold([[20_100, position(at(0.3))]], resting)
    expect(cursorsToDraw(movedAgain, 20_101)[0].idle).toBe(false)
  })

  it('counts an arrival when a cursor first appears, and again when it moves after being idle or gone', () => {
    // The overlay shows the name anew for each value of `arrivedAt`.
    const arrivedAt = (roster: CursorRoster, now: number) => cursorsToDraw(roster, now)[0].arrivedAt
    const first = fold([[0, position(at(0.1))]])
    expect(arrivedAt(first, 1)).toBe(0)

    // Moving while active is not an arrival.
    const moving = fold([[5_000, position(at(0.2))]], first)
    expect(arrivedAt(moving, 5_001)).toBe(0)

    // A keepalive from an idle cursor is not one either.
    const resting = fold([[20_000, position(at(0.2))]], moving)
    expect(arrivedAt(resting, 20_001)).toBe(0)

    const backFromIdle = fold([[21_000, position(at(0.4))]], resting)
    expect(arrivedAt(backFromIdle, 21_001)).toBe(21_000)

    const backFromGone = fold([[22_000, position(null)], [30_000, position(at(0.4))]], backFromIdle)
    expect(arrivedAt(backFromGone, 30_001)).toBe(30_000)

    // Heard again after running out, before anything pruned it.
    const backFromExpired = fold([[DASHBOARD_POINTER_EXPIRY_MS + 5, position(at(0.1))]], first)
    expect(arrivedAt(backFromExpired, DASHBOARD_POINTER_EXPIRY_MS + 6)).toBe(DASHBOARD_POINTER_EXPIRY_MS + 5)
  })

  it(`draws at most ${MAX_DRAWN_CURSORS} cursors, the most recently moved`, () => {
    const roster = fold(Array.from({ length: 10 }, (_, index): [number, DashboardPointerEvent] => [index, position(at(0.1), { id: `person-${index}` })]))
    const drawn = cursorsToDraw(roster, 20)
    expect(drawn).toHaveLength(MAX_DRAWN_CURSORS)
    expect(drawn.map(cursor => cursor.sender.id).sort()).toEqual(['person-2', 'person-3', 'person-4', 'person-5', 'person-6', 'person-7', 'person-8', 'person-9'])
  })

  it('keeps a few cursors per person, dropping the one least recently heard of: a tab id is the sender\'s word', () => {
    expect(DASHBOARD_POINTER_MAX_PER_PERSON).toBe(3)
    const roster = fold([
      [0, position(at(0.1), { tabId: 'sam-tab-0001' })],
      [10, position(at(0.2), { tabId: 'sam-tab-0002' })],
      [20, position(at(0.3), { tabId: 'sam-tab-0003' })],
      [25, position(at(0.9), { id: 'priya', tabId: 'priya-tab-01' })],
      // The first tab is heard again, so the second is now the oldest.
      [30, position(at(0.15), { tabId: 'sam-tab-0001' })],
      [40, position(at(0.4), { tabId: 'sam-tab-0004' })],
    ])
    expect([...roster.cursors.keys()].sort()).toEqual(['priya:priya-tab-01', 'sam:sam-tab-0001', 'sam:sam-tab-0003', 'sam:sam-tab-0004'])
    // Many made-up tabs leave the same few, and everyone else's.
    const flooded = fold(Array.from({ length: 50 }, (_, i): [number, DashboardPointerEvent] => [50 + i, position(at(0.5), { tabId: `sam-flood-${String(i).padStart(4, '0')}` })]), roster)
    expect([...flooded.cursors.values()].filter(cursor => cursor.sender.id === 'sam')).toHaveLength(DASHBOARD_POINTER_MAX_PER_PERSON)
    expect(flooded.cursors.has('priya:priya-tab-01')).toBe(true)
  })

  it('keeps a ring per person when several call for a look at once, each ending on its own time', () => {
    const nora = { id: 'nora', name: 'Nora Patel', avatarColor: 'tonal-pink' as const }
    const noraLooks = (anchor: DashboardPointerAnchor): DashboardPointerEvent => ({ kind: 'look', sender: nora, tabId: 'nora-tab-0001', anchor })
    const vic = { id: 'vic', name: 'Vic Osei', avatarColor: 'tonal-blue' as const }
    const vicLooks = (anchor: DashboardPointerAnchor): DashboardPointerEvent => ({ kind: 'look', sender: vic, tabId: 'vic-tab-0001', anchor })
    // The same instant, and the same element: neither replaces the other.
    const roster = fold([[1_000, look(at(0.2))], [1_000, noraLooks(at(0.2))], [1_400, vicLooks(at(0.8, '#table'))]])
    expect(looksToDraw(roster, 1_500).map(ring => [ring.sender.id, ring.anchor.selector, ring.at])).toEqual([
      ['sam', '#chart', 1_000], ['nora', '#chart', 1_000], ['vic', '#table', 1_400],
    ])
    expect(new Set(looksToDraw(roster, 1_500).map(ring => ring.id)).size).toBe(3)
    // Each person's arrow is where they looked.
    expect(cursorsToDraw(roster, 1_500).map(cursor => [cursor.sender.id, cursor.anchor.selector]).sort()).toEqual([['nora', '#chart'], ['sam', '#chart'], ['vic', '#table']])
    // The first two end together; the later one plays out.
    expect(looksToDraw(roster, 1_000 + LOOK_RING_MS).map(ring => ring.anchor.selector)).toEqual(['#table'])
    expect(nextRosterChangeAt(roster, 1_000 + LOOK_RING_MS)).toBe(1_400 + LOOK_RING_MS)
    expect(looksToDraw(roster, 1_400 + LOOK_RING_MS)).toEqual([])
  })

  it('draws one ring for a person whose looks come faster than a browser sends them, and still moves their arrow', () => {
    // An honest browser sends a look at most once an interval; this one does not.
    const fast = fold([[1_000, look(at(0.2))], [1_000 + DASHBOARD_POINTER_LOOK_INTERVAL_MS / 2, look(at(0.6))]])
    expect(looksToDraw(fast, 1_600).map(ring => ring.anchor.fx)).toEqual([0.2])
    const [cursor] = cursorsToDraw(fast, 1_600)
    expect([cursor.anchor.fx, cursor.arrivedAt]).toEqual([0.6, 1_000 + DASHBOARD_POINTER_LOOK_INTERVAL_MS / 2])
    // Once the interval has passed, the next one is a ring again; the first is still playing.
    expect(LOOK_RING_MS).toBeGreaterThan(DASHBOARD_POINTER_LOOK_INTERVAL_MS)
    const next = fold([[1_000 + DASHBOARD_POINTER_LOOK_INTERVAL_MS, look(at(0.9))]], fast)
    expect(looksToDraw(next, 1_000 + DASHBOARD_POINTER_LOOK_INTERVAL_MS).map(ring => ring.anchor.fx)).toEqual([0.2, 0.9])
    // Someone else in the same instant as the refused one is not held to that person's pace.
    const nora = { id: 'nora', name: 'Nora Patel', avatarColor: 'tonal-pink' as const }
    const both = fold([[1_500, { kind: 'look', sender: nora, tabId: 'nora-tab-0001', anchor: at(0.4) }]], fast)
    expect(looksToDraw(both, 1_600).map(ring => ring.sender.id)).toEqual(['sam', 'nora'])
  })

  it('makes a short-lived ring for a look, which also places the cursor and counts as an arrival', () => {
    const idle = fold([[0, position(at(0.1))]])
    const roster = fold([[15_000, look(at(0.6))]], idle)
    expect(looksToDraw(roster, 15_000 + LOOK_RING_MS - 1)).toHaveLength(1)
    expect(looksToDraw(roster, 15_000 + LOOK_RING_MS)).toEqual([])
    const [cursor] = cursorsToDraw(roster, 15_001)
    expect(cursor.anchor.fx).toBe(0.6)
    expect(cursor.arrivedAt).toBe(15_000)
    expect(pruneCursorRoster(roster, 15_000 + LOOK_RING_MS).looks).toEqual([])

    // A look where the pointer already is still calls for attention.
    const again = fold([[16_500, look(at(0.6))]], roster)
    expect(cursorsToDraw(again, 16_501)[0].arrivedAt).toBe(16_500)
  })

  it('says when what is drawn next changes with no event', () => {
    expect(nextRosterChangeAt(EMPTY_CURSOR_ROSTER, 0)).toBeNull()
    const roster = fold([[0, look(at(0.1))]])
    expect(nextRosterChangeAt(roster, 0)).toBe(LOOK_RING_MS)
    // The name's few seconds are the overlay's own (a CSS animation), not a deadline here.
    expect(nextRosterChangeAt(roster, LOOK_RING_MS)).toBe(DASHBOARD_POINTER_IDLE_MS)
    expect(nextRosterChangeAt(roster, DASHBOARD_POINTER_IDLE_MS)).toBe(DASHBOARD_POINTER_EXPIRY_MS)
    expect(nextRosterChangeAt(roster, DASHBOARD_POINTER_EXPIRY_MS)).toBeNull()
  })
})
