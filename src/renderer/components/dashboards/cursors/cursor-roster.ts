/**
 * Which teammates' cursors to draw on a dashboard, folded from the events the
 * cursor connection delivers. Pure: every function takes the time, so the
 * rules can be tested without a clock.
 *
 * The server decides whose arrows this viewer gets (one per person, a bounded
 * number of people) and says when one ends (`anchor: null`). The roster draws
 * what it is given, and forgets a cursor nothing has been heard of for
 * `DASHBOARD_POINTER_EXPIRY_MS`: its server went away without saying so.
 */
import {
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_IDLE_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  type DashboardPointerAnchor,
  type DashboardPointerEvent,
  type DashboardPointerSender,
} from '@shared/lib/dashboard-pointer/pointer-schema'

/** How long a cursor's name stays up after its arrow is drawn for an arrival. */
export const CURSOR_NAME_ON_ARRIVAL_MS = 3_000
/** How long a "look here" ring lasts. */
export const LOOK_RING_MS = 1_200
/** Rings kept at once, so a burst of looks cannot grow the roster without bound. */
const MAX_LOOKS = 16

export interface RosterCursor {
  /** The person's id: one arrow each. */
  key: string
  sender: DashboardPointerSender
  anchor: DashboardPointerAnchor
  /** Any event for this cursor, a resting position said again included. */
  lastHeardAt: number
  /** The anchor last changed. The same position said again is not a move. */
  lastMovedAt: number
  /**
   * First position after none, a move after being idle, or a look: a new value
   * is a new arrival, and the overlay shows the name again when it draws it.
   */
  arrivedAt: number
}

export interface RosterLook {
  id: string
  key: string
  sender: DashboardPointerSender
  anchor: DashboardPointerAnchor
  at: number
}

export interface CursorRoster {
  cursors: ReadonlyMap<string, RosterCursor>
  looks: readonly RosterLook[]
}

export const EMPTY_CURSOR_ROSTER: CursorRoster = { cursors: new Map(), looks: [] }

/** A cursor as the overlay draws it at one moment. */
export interface DrawnCursor extends RosterCursor {
  idle: boolean
}

function sameAnchor(a: DashboardPointerAnchor, b: DashboardPointerAnchor): boolean {
  return a.selector === b.selector && a.fx === b.fx && a.fy === b.fy && a.route === b.route
}

function isIdle(cursor: RosterCursor, now: number): boolean {
  return now - cursor.lastMovedAt >= DASHBOARD_POINTER_IDLE_MS
}

function isExpired(cursor: RosterCursor, now: number): boolean {
  return now - cursor.lastHeardAt >= DASHBOARD_POINTER_EXPIRY_MS
}

let lookSequence = 0

/** The server has already left out the viewer's own cursor. */
export function applyPointerEvent(roster: CursorRoster, event: DashboardPointerEvent, now: number): CursorRoster {
  const key = event.sender.id
  const cursors = new Map(roster.cursors)
  if (event.anchor === null) {
    if (!cursors.delete(key)) return roster
    return { ...roster, cursors }
  }
  const known = cursors.get(key)
  // One that ran out but was not pruned yet is gone: what comes next is an arrival.
  const previous = known && !isExpired(known, now) ? known : undefined
  const moved = !previous || !sameAnchor(previous.anchor, event.anchor)
  const arrived = event.kind === 'look' || !previous || (moved && isIdle(previous, now))
  cursors.set(key, {
    key,
    sender: event.sender,
    anchor: event.anchor,
    lastHeardAt: now,
    lastMovedAt: moved ? now : previous.lastMovedAt,
    arrivedAt: arrived ? now : previous.arrivedAt,
  })
  if (event.kind !== 'look') return { ...roster, cursors }
  // A person's browser sends a look at most once an interval; one that sends more gets one ring, not a wall of them.
  if (roster.looks.some(ring => ring.key === key && now - ring.at < DASHBOARD_POINTER_LOOK_INTERVAL_MS)) return { ...roster, cursors }
  const look: RosterLook = { id: `look-${++lookSequence}`, key, sender: event.sender, anchor: event.anchor, at: now }
  return { cursors, looks: [...roster.looks, look].slice(-MAX_LOOKS) }
}

/** The roster without what has run out: cursors not heard of, rings that finished. The same object when nothing has. */
export function pruneCursorRoster(roster: CursorRoster, now: number): CursorRoster {
  const expired = [...roster.cursors.values()].filter(cursor => isExpired(cursor, now))
  const looks = roster.looks.filter(look => now - look.at < LOOK_RING_MS)
  if (!expired.length && looks.length === roster.looks.length) return roster
  const cursors = new Map(roster.cursors)
  for (const cursor of expired) cursors.delete(cursor.key)
  return { cursors, looks }
}

/** The arrows to draw now, in a stable order. */
export function cursorsToDraw(roster: CursorRoster, now: number): DrawnCursor[] {
  return [...roster.cursors.values()]
    .filter(cursor => !isExpired(cursor, now))
    // Drawn in key order, so an arrow keeps its element (and its transition) whoever moved last.
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(cursor => ({ ...cursor, idle: isIdle(cursor, now) }))
}

/** The rings to draw now. */
export function looksToDraw(roster: CursorRoster, now: number): RosterLook[] {
  return roster.looks.filter(look => now - look.at < LOOK_RING_MS)
}

/**
 * The next instant at which what is drawn changes with no event: an arrow
 * goes idle, a cursor runs out, a ring ends. Null when nothing
 * is pending, so an empty dashboard keeps no timer.
 */
export function nextRosterChangeAt(roster: CursorRoster, now: number): number | null {
  const instants: number[] = []
  for (const cursor of roster.cursors.values()) {
    instants.push(cursor.lastMovedAt + DASHBOARD_POINTER_IDLE_MS, cursor.lastHeardAt + DASHBOARD_POINTER_EXPIRY_MS)
  }
  for (const look of roster.looks) instants.push(look.at + LOOK_RING_MS)
  const upcoming = instants.filter(at => at > now)
  return upcoming.length ? Math.min(...upcoming) : null
}
