/**
 * Which teammates' cursors to draw on a dashboard, folded from the pointer
 * stream's events. Pure: every function takes the time, so the rules can be
 * tested without a clock.
 *
 * The server keeps nothing, so this is the only memory of a cursor. A cursor
 * ends when its owner says so (`anchor: null`) or when nothing has been heard
 * of it for `DASHBOARD_POINTER_EXPIRY_MS` (the tab went away without saying).
 */
import {
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_IDLE_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_MAX_PER_PERSON,
  dashboardPointerKey,
  type DashboardPointerAnchor,
  type DashboardPointerEvent,
  type DashboardPointerSender,
} from '@shared/lib/dashboard-pointer/pointer-schema'

/** How long a cursor's name stays up after its arrow is drawn for an arrival. */
export const CURSOR_NAME_ON_ARRIVAL_MS = 3_000
/** How long a "look here" ring lasts. */
export const LOOK_RING_MS = 1_200
/** Arrows drawn at once; past it the most recently moved win. A dashboard is small, and more arrows than this hide it. */
export const MAX_DRAWN_CURSORS = 8
/** Rings kept at once, so a burst of looks cannot grow the roster without bound. */
const MAX_LOOKS = 16

export interface RosterCursor {
  /** One per person's tab (`dashboardPointerKey`). */
  key: string
  sender: DashboardPointerSender
  anchor: DashboardPointerAnchor
  /** Any event for this cursor, a keepalive included. */
  lastHeardAt: number
  /** The anchor last changed. A keepalive repeating it is not a move. */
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

/**
 * The roster after one event. Events of `ownTabId` are dropped: the stream
 * echoes this tab's own reports, and your own cursor is never drawn. The same
 * person's other tab is another cursor.
 */
export function applyPointerEvent(roster: CursorRoster, event: DashboardPointerEvent, now: number, ownTabId: string): CursorRoster {
  if (event.tabId === ownTabId) return roster
  const key = dashboardPointerKey(event)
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
  // A tab id is the sender's word: without a bound one member could fill every arrow, and every roster, with their own.
  if (!known) {
    const theirs = [...cursors.values()].filter(cursor => cursor.sender.id === event.sender.id).sort((a, b) => a.lastHeardAt - b.lastHeardAt)
    for (const oldest of theirs.slice(0, Math.max(0, theirs.length - DASHBOARD_POINTER_MAX_PER_PERSON + 1))) cursors.delete(oldest.key)
  }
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

/** The arrows to draw now: at most `MAX_DRAWN_CURSORS`, the most recently moved, in a stable order. */
export function cursorsToDraw(roster: CursorRoster, now: number): DrawnCursor[] {
  return [...roster.cursors.values()]
    .filter(cursor => !isExpired(cursor, now))
    .sort((a, b) => b.lastMovedAt - a.lastMovedAt)
    .slice(0, MAX_DRAWN_CURSORS)
    // Drawn in key order, so an arrow keeps its element (and its transition) as others move past it in recency.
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
