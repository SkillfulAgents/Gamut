/**
 * The short-lived list of who is in each agent: one strong AppState record
 * per agent, holding an entry per visible tab. Nothing is written to the
 * database and nothing is kept after people leave.
 *
 * Every change is one conditional write decided from what the record holds
 * (`reduceRecord`), so two tabs reporting at once cannot lose each other's
 * entry. Each write also drops the entries that have run out.
 *
 * Expiry runs nothing: an entry that is not renewed just stops counting. The
 * next report to the same agent drops it and says the roster changed; a reader
 * leaves it out by the clock either way.
 */
import { appState, defineNamespace, reduceRecord } from '@shared/lib/app-state'
import { captureMessage } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import {
  PRESENCE_CHANGED_EVENT, PRESENCE_ENTRIES_PER_PERSON_MAX, PRESENCE_MIN_RENEW_MS, PRESENCE_RECORD_MAX, PRESENCE_TTL_MS,
  presencePlaceKey, presenceRecordSchema,
  type PresenceEntry, type PresencePlace, type PresenceReport,
} from './presence-schema'

/**
 * Key part: the agent's slug. The record lives as long as someone renews an
 * entry in it (`reset`), and is gone 75 s after the last write, so an agent
 * nobody is in holds nothing.
 */
const presence = defineNamespace({
  name: 'presence:agent',
  consistency: 'strong',
  schema: presenceRecordSchema,
  expiry: { ttlMs: PRESENCE_TTL_MS, onUpdate: 'reset' },
})

/** Who is where: a person once per place, however many tabs they have there. */
function rosterOf(entries: readonly PresenceEntry[]): Set<string> {
  return new Set(entries.map(entry => `${entry.userId}\n${presencePlaceKey(entry.place)}`))
}

function sameRoster(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every(item => b.has(item))
}

export interface PresenceReportOutcome {
  /** Who-is-where changed, which is when the caller announces it. */
  readonly changed: boolean
  /** The record was full and the report was not kept: the person is not shown. */
  readonly dropped: boolean
}

/**
 * Records that a tab of `userId` is in a place of the agent, or has left.
 * A renewal and a second tab in the same place change nothing anyone can
 * see, so they resolve to `changed: false`.
 *
 * Two bounds, because the tab id is the browser's to choose. A person holds
 * at most PRESENCE_ENTRIES_PER_PERSON_MAX entries: a new tab past that takes
 * the place of their own entry that runs out soonest, so one person cannot
 * crowd out the rest. The record holds at most PRESENCE_RECORD_MAX: a new tab
 * past that is dropped.
 *
 * Callers authorize the agent and check the place first. Rejects with
 * `ReduceRecordExhaustedError` when the record had too many writers at once.
 */
export async function reportPresence(agentSlug: string, userId: string, report: PresenceReport): Promise<PresenceReportOutcome> {
  return reduceRecord(presence.key(agentSlug), (current) => {
    // Read here, not outside: a decision made again after a conflict uses the time it is made.
    const now = Date.now()
    const stored = current?.entries ?? []
    const live = stored.filter(entry => entry.expiresAt > now)
    const mine = live.find(entry => entry.userId === userId && entry.tabId === report.tabId)
    const others = live.filter(entry => entry !== mine)

    let next: PresenceEntry[]
    let dropped = false
    if (report.state === 'left') {
      next = others
    } else {
      const entry: PresenceEntry = { userId, tabId: report.tabId, place: report.place, expiresAt: now + PRESENCE_TTL_MS }
      const theirs = others.filter(other => other.userId === userId)
      if (mine) {
        next = [...others, entry]
      } else if (theirs.length >= PRESENCE_ENTRIES_PER_PERSON_MAX) {
        // The first of equals: entries are stored in the order they were written.
        const oldest = theirs.reduce((soonest, other) => (other.expiresAt < soonest.expiresAt ? other : soonest))
        next = [...others.filter(other => other !== oldest), entry]
      } else if (others.length >= PRESENCE_RECORD_MAX) {
        next = others
        dropped = true
      } else {
        next = [...others, entry]
      }
    }

    const changed = !sameRoster(rosterOf(stored), rosterOf(next))
    // Nothing to write when nothing would differ: no entry of this tab, or a
    // renewal right after the last one, with nothing run out to drop.
    const renewedJustNow = report.state === 'here' && !!mine
      && presencePlaceKey(mine.place) === presencePlaceKey(report.place)
      && now - (mine.expiresAt - PRESENCE_TTL_MS) < PRESENCE_MIN_RENEW_MS
    const nothingToDo = (report.state === 'left' && !mine) || renewedJustNow || dropped
    if (!changed && nothingToDo && live.length === stored.length) return { result: { changed: false, dropped } }
    if (next.length === 0) return { result: { changed, dropped }, value: null }
    return { result: { changed, dropped }, value: { entries: next } }
  })
}

/** Who is in each of these agents now, a person once per place. Callers authorize the agents first. */
export async function readPresence(agentSlugs: readonly string[]): Promise<Map<string, { userId: string; place: PresencePlace }[]>> {
  const records = await appState().getMany(agentSlugs.map(slug => presence.key(slug)))
  const now = Date.now()
  return new Map(agentSlugs.map((slug, index) => {
    const seen = new Set<string>()
    const here: { userId: string; place: PresencePlace }[] = []
    for (const entry of records[index]?.value.entries ?? []) {
      const key = `${entry.userId}\n${presencePlaceKey(entry.place)}`
      if (entry.expiresAt <= now || seen.has(key)) continue
      seen.add(key)
      here.push({ userId: entry.userId, place: entry.place })
    }
    return [slug, here]
  }))
}

/**
 * Tells the agent's members to read its presence again. On the agent's feed
 * channel, which only the streams of people who can open the agent follow, and
 * which re-checks access on every event. It carries no names and no places.
 */
export function announcePresenceChanged(agentSlug: string): void {
  globalFeed.publish({ type: PRESENCE_CHANGED_EVENT, agentSlug })
}

/**
 * A report that was not kept, as a signal someone can alarm on: without it a
 * person missing from the row looks exactly like a person who is not there.
 * `record-full` is the agent's record at PRESENCE_RECORD_MAX; `write-contended`
 * is a write that lost every attempt to other writers.
 *
 * Tagged with the agent only. Who reported, from which tab and in which
 * session stay out of it. Never throws: `captureMessage` swallows its own
 * failures.
 */
export function signalPresenceReportDropped(agentSlug: string, reason: 'record-full' | 'write-contended'): void {
  captureMessage(`Presence report dropped: ${reason}`, {
    level: 'warning',
    tags: { service: 'presence', operation: 'report', reason, agentSlug },
  })
}
