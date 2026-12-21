import { DASHBOARD_POINTER_IDLE_MS, MAX_DRAWN_CURSORS, type DashboardPointerEvent } from './pointer-schema'

type Slot = { event: DashboardPointerEvent; moved: number; dirty: boolean }

/**
 * What one receiver is sent next: one arrow per person, at the tab that last
 * said where their pointer is, and at most `MAX_DRAWN_CURSORS` people. It
 * never keeps a room-sized roster or a history of moves. Active arrows stay
 * put during a burst; a deliberate look can displace even an active one; a
 * resting position said again does not renew movement priority.
 */
export class PointerBatch {
  private readonly slots = new Map<string, Slot>()
  private readonly sent = new Map<string, DashboardPointerEvent>()
  private readonly looks = new Map<string, DashboardPointerEvent>()

  push(event: DashboardPointerEvent, now: number): boolean {
    const key = event.sender.id
    const old = this.slots.get(key)
    // A tab's "left" ends only the arrow that tab placed: the person's pointer may be in another tab by now.
    if (!event.anchor) return old?.event.tabId === event.tabId && this.slots.delete(key)
    if (!old && this.slots.size >= MAX_DRAWN_CURSORS) {
      const oldest = [...this.slots.values()].reduce((a, b) => (a.moved <= b.moved ? a : b))
      if (event.kind !== 'look' && now - oldest.moved < DASHBOARD_POINTER_IDLE_MS) return false
      this.slots.delete(oldest.event.sender.id)
    }
    const previous = old?.event.anchor
    const next = event.anchor
    const resting =
      event.kind === 'position' &&
      previous &&
      previous.selector === next.selector &&
      previous.route === next.route &&
      previous.fx === next.fx &&
      previous.fy === next.fy
    this.slots.set(key, { event, moved: resting && old ? old.moved : now, dirty: true })
    if (event.kind === 'look') {
      this.looks.set(key, event)
      if (this.looks.size > MAX_DRAWN_CURSORS) this.looks.delete(this.looks.keys().next().value!)
    }
    return true
  }

  take(): DashboardPointerEvent[] {
    const events: DashboardPointerEvent[] = []
    for (const [key, event] of this.sent) {
      if (!this.slots.has(key)) {
        events.push({ ...event, kind: 'position', anchor: null })
        this.sent.delete(key)
      }
    }
    for (const [key, look] of this.looks) {
      events.push(look)
      if (!this.slots.has(key)) events.push({ ...look, kind: 'position', anchor: null })
    }
    for (const [key, slot] of this.slots) {
      if (!slot.dirty) continue
      if (this.looks.get(key) !== slot.event) events.push(slot.event)
      this.sent.set(key, slot.event)
      slot.dirty = false
    }
    this.looks.clear()
    return events
  }
}
