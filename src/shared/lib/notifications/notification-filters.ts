import { z } from 'zod'

/**
 * The Notifications page's type filters, grouped by what the person has to do
 * about a notification rather than by its stored type: `session_waiting` alone
 * covers questions, approvals, sign-ins, secrets and reviews.
 *
 * Renderer-safe leaf (no DB import), so the server's `?types=` filter, the
 * page's tabs and their counts read one map and can never drift.
 */

/**
 * Every type a notification can have. Older rows of a retired type can still
 * be in the table: every read leaves them out (notification-service's
 * `visibleRows`), so nothing lists, counts or shows them.
 */
export const NOTIFICATION_TYPES = [
  'session_complete',
  'session_waiting',
  'session_chat_integration',
  'session_mention',
  // A Viewer's request for a change on a dashboard: raised (to the agent's
  // Owners), then approved, declined or done (to the Viewer). It opens the
  // dashboard at the request, not a session, and shows under All only.
  'dashboard_request',
] as const
export type NotificationTypeName = (typeof NOTIFICATION_TYPES)[number]

export const notificationTypeSchema = z.enum(NOTIFICATION_TYPES)

/**
 * Types no longer written: automation runs, which now only refresh iPhones.
 * A desktop older than that still names them (its Automations tab) and
 * expects their counts, and an older server still sends them, so the wire
 * takes them and drops them.
 */
export const RETIRED_NOTIFICATION_TYPES = ['session_scheduled', 'session_webhook'] as const

/** A type a request may name: a current one, or a retired one an older client still asks for. */
const requestedTypeSchema = z.enum([...NOTIFICATION_TYPES, ...RETIRED_NOTIFICATION_TYPES])

function isCurrentType(type: string): type is NotificationTypeName {
  return (NOTIFICATION_TYPES as readonly string[]).includes(type)
}

/** Filters over the local `notifications` table, in tab order. */
export const AGENT_NOTIFICATION_FILTERS = {
  mentions: ['session_mention'],
  'needs-you': ['session_waiting'],
  completed: ['session_complete'],
  automations: ['session_chat_integration'],
} as const satisfies Record<string, readonly NotificationTypeName[]>

export type AgentNotificationFilter = keyof typeof AGENT_NOTIFICATION_FILTERS

/**
 * Every tab: `all`, the agent filters, and `announcements` (platform
 * notifications, which come from the platform proxy and never reach the local table).
 */
export const NOTIFICATION_FILTERS = ['all', 'mentions', 'needs-you', 'completed', 'automations', 'announcements'] as const
export type NotificationFilter = (typeof NOTIFICATION_FILTERS)[number]

export const notificationFilterSchema = z.enum(NOTIFICATION_FILTERS)

export function isAgentNotificationFilter(filter: NotificationFilter): filter is AgentNotificationFilter {
  return Object.hasOwn(AGENT_NOTIFICATION_FILTERS, filter)
}

/** The stored types a filter shows; undefined for `all` (no narrowing) and `announcements` (none). */
export function notificationFilterTypes(filter: NotificationFilter): readonly NotificationTypeName[] | undefined {
  return isAgentNotificationFilter(filter) ? AGENT_NOTIFICATION_FILTERS[filter] : undefined
}

/**
 * Parse a `types` query value (comma-separated) at the API boundary.
 * Absent or empty means no filter. An unknown type fails the parse, so a typo
 * can't quietly turn into "show everything"; so does naming only retired
 * types. A retired type beside current ones is dropped.
 */
export const notificationTypesQuerySchema = z
  .string()
  .optional()
  .transform((raw) => (raw ? raw.split(',').map((t) => t.trim()).filter(Boolean) : []))
  .pipe(z.array(requestedTypeSchema))
  .transform((types) => (types.length > 0 ? types.filter(isCurrentType) : undefined))
  .refine((types) => types === undefined || types.length > 0, 'Only retired notification types')

/** Body of `POST /api/notifications/read-all`: optional types narrow the write (retired ones dropped). */
export const readAllNotificationsBodySchema = z.object({
  types: z.array(requestedTypeSchema).min(1)
    .transform((types) => types.filter(isCurrentType))
    .pipe(z.array(notificationTypeSchema).min(1))
    .optional(),
})

const typeCountSchema = z.object({
  total: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
})

/**
 * Per-type totals (every type present, zero-filled) for tab counts and hiding
 * empty tabs. Read leniently: a server of another version can name a type
 * this client doesn't know (dropped) or leave one out (zero).
 */
export const notificationTypeCountsSchema = z.record(z.string(), typeCountSchema).transform((counts) =>
  Object.fromEntries(NOTIFICATION_TYPES.map((type) => [type, counts[type] ?? { total: 0, unread: 0 }])) as Record<NotificationTypeName, z.infer<typeof typeCountSchema>>)
export type NotificationTypeCounts = z.output<typeof notificationTypeCountsSchema>

/** Badge and tab counts share one response/cache; older servers omit the newer fields. */
export const notificationCountsSchema = z.object({
  count: z.number().int().nonnegative(),
  mentions: z.number().int().nonnegative().optional(),
  types: notificationTypeCountsSchema.optional(),
})
export type NotificationCounts = z.infer<typeof notificationCountsSchema>
