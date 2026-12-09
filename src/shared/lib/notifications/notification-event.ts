import type { NotificationType } from '@shared/lib/services/notification-service'

/**
 * The canonical, delivery-agnostic notification payload.
 *
 * Built exactly once per trigger in NotificationManager (after the DB record
 * exists, so `notificationId` is always set) and handed to every registered
 * NotificationChannel. Channels own their own wire format — SSE frame,
 * declarative Web Push JSON, etc. — but all render from this one object, so
 * adding a delivery platform never touches the trigger sites.
 */
export interface NotificationEvent {
  notificationId: string
  type: NotificationType
  sessionId: string
  agentSlug: string
  title: string
  body: string
  /**
   * Origin-relative click-through target (e.g. `/agents/x/sessions/y`).
   * Channels that need an absolute URL (Web Push `navigate`) resolve it
   * against the address the receiving device actually uses.
   */
  navigatePath: string
  /** Action buttons, where the channel's surface supports them. */
  actions?: Array<{ text: string }>
  /** Opaque metadata round-tripped to the click/action dispatcher. */
  actionContext?: Record<string, unknown>
  /** A targeted notification (a mention, or one for a session's participants): every channel delivers it to this user only. */
  recipientUserId?: string
  /** The message a mention tags, so a click lands on it. */
  messageUuid?: string
  /** A `dashboard_request`: the dashboard and the request a click lands on. */
  dashboardSlug?: string
  dashboardRequestId?: string
}

/**
 * A session changed in a way a device may want to show, and nobody is told:
 * nothing is stored and nothing pops up. Channels with a silent form (an
 * iPhone's background push) carry it so what they show stays current.
 * `type` is what the device reads: a notification type, or an automation run
 * that notifies no one.
 */
export interface SessionSignal {
  type: NotificationType | 'session_scheduled' | 'session_webhook'
  sessionId: string
  agentSlug: string
  /** These people's devices are skipped: a notification already reaches them. */
  exceptUserIds?: readonly string[]
}
