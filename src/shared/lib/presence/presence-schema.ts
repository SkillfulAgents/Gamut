/**
 * Presence: who has a place of an agent open in a visible tab right now.
 * docs/presence.md has the rules. Everything that crosses a boundary (the
 * report a browser posts, the record AppState holds, the batch read, the feed
 * hint) is validated here.
 */
import { z } from 'zod'
import { avatarOverrideSchema, providerImageSchema } from '@shared/lib/user-profile-schema'
import { DEFAULT_PERSON_COLOR, personColorSchema } from '@shared/lib/person-color'

/** How often a visible tab renews its entry. */
export const PRESENCE_HEARTBEAT_MS = 30_000
/**
 * How long an entry counts without being renewed: two heartbeats and a margin,
 * so one lost or late report does not make a person flicker to away.
 */
export const PRESENCE_TTL_MS = 75_000
/**
 * A renewal this soon after the entry's last write changes nothing worth a
 * compare-and-set (a remount, a tab shown again within seconds).
 */
export const PRESENCE_MIN_RENEW_MS = 10_000
/**
 * Entries one agent's record holds. Past it the report is dropped: the person
 * is not shown, and nothing else breaks.
 */
export const PRESENCE_RECORD_MAX = 500
/**
 * Entries one person may hold in one agent's record. The tab id is the
 * browser's to choose, so without this one person could fill the record and
 * every other person's report would be dropped. A person's report past it
 * replaces their own entry that runs out soonest. Well above honest use: only
 * visible tabs report.
 */
export const PRESENCE_ENTRIES_PER_PERSON_MAX = 8
/** Agents one batch read may ask about; the client splits a longer list. */
export const MAX_PRESENCE_BATCH_SIZE = 100

/**
 * Where in an agent a tab is. A place is a session or a dashboard: the two
 * things people can be in together. Nothing else is reported.
 */
export const presencePlaceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('dashboard'), dashboardSlug: z.string().min(1).max(256) }),
])
export type PresencePlace = z.infer<typeof presencePlaceSchema>

/** One string per place, for comparing and keying. */
export function presencePlaceKey(place: PresencePlace): string {
  return place.kind === 'session' ? `session:${place.sessionId}` : `dashboard:${place.dashboardSlug}`
}

/**
 * What a tab posts. `tabId` is random per tab and tells one person's two tabs
 * apart, so closing one does not remove the other. `left` needs no place: a
 * tab is in one place at a time.
 */
export const presenceReportSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('here'), tabId: z.string().min(8).max(64), place: presencePlaceSchema }),
  z.object({ state: z.literal('left'), tabId: z.string().min(8).max(64) }),
])
export type PresenceReport = z.infer<typeof presenceReportSchema>

const presenceEntrySchema = z.object({
  userId: z.string().min(1),
  tabId: z.string().min(1),
  place: presencePlaceSchema,
  /** Epoch ms, from the clock of the process that wrote it: when the entry stops counting. */
  expiresAt: z.number().int(),
})
export type PresenceEntry = z.infer<typeof presenceEntrySchema>

/** One agent's record in AppState: every tab that is in it now. */
export const presenceRecordSchema = z.object({ entries: z.array(presenceEntrySchema).max(PRESENCE_RECORD_MAX) })
export type PresenceRecord = z.infer<typeof presenceRecordSchema>

/** A person who is here, with what a face needs, and the place they are in. */
export const presentPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  image: z.union([avatarOverrideSchema, providerImageSchema]).nullable(),
  /** Their stored color, as a member carries it (agent-members-schema.ts). */
  avatarColor: personColorSchema.default(DEFAULT_PERSON_COLOR),
  place: presencePlaceSchema,
})
export type PresentPerson = z.infer<typeof presentPersonSchema>

export const presenceBatchRequestSchema = z.object({
  agentSlugs: z.array(z.string().min(1).max(255)).min(1).max(MAX_PRESENCE_BATCH_SIZE),
})
export const presenceBatchResponseSchema = z.record(z.string(), z.discriminatedUnion('status', [
  z.object({ status: z.literal(200), here: z.array(presentPersonSchema) }),
  z.object({ status: z.literal(403) }),
  z.object({ status: z.literal(404) }),
]))

/** The feed's hint that an agent's presence changed. It says only "read again". */
export const PRESENCE_CHANGED_EVENT = 'agent_presence_changed'
export const presenceChangedEventSchema = z.object({ type: z.literal(PRESENCE_CHANGED_EVENT), agentSlug: z.string().min(1) })
