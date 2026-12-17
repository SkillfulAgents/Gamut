import { describe, expect, it } from 'vitest'
import { notificationCountsSchema } from './notification-filters'
import { isNotificationTypeEnabled } from './notification-preferences'

const zero = { total: 0, unread: 0 }

describe('notification counts on the wire', () => {
  it("drops a type this client doesn't know: an older server still counts automation runs", () => {
    const counts = notificationCountsSchema.parse({
      count: 1,
      types: {
        session_complete: { total: 2, unread: 1 },
        session_waiting: zero,
        session_scheduled: { total: 5, unread: 5 },
        session_webhook: { total: 1, unread: 1 },
        session_chat_integration: zero,
        session_mention: zero,
      },
    })
    expect(counts.types).toEqual({
      session_complete: { total: 2, unread: 1 },
      session_waiting: zero,
      session_chat_integration: zero,
      session_mention: zero,
      // Left out by a server older than the type: zero, as the next test says.
      dashboard_request: zero,
    })
  })

  it('counts a type the server left out as zero', () => {
    const counts = notificationCountsSchema.parse({ count: 0, types: { session_complete: { total: 1, unread: 0 } } })
    expect(counts.types?.session_mention).toEqual(zero)
    expect(counts.types?.session_complete).toEqual({ total: 1, unread: 0 })
  })

  it('still rejects a malformed count', () => {
    expect(notificationCountsSchema.safeParse({ count: 0, types: { session_complete: { total: -1, unread: 0 } } }).success).toBe(false)
  })
})

describe('retired notification types', () => {
  const settings = { enabled: true, sessionComplete: true, sessionWaiting: true, platformNotification: true, notifyWhenUnfocused: false }

  it.each(['session_scheduled', 'session_webhook'])('%s never pops up, whatever an older server sends', (type) => {
    expect(isNotificationTypeEnabled(settings, type)).toBe(false)
  })

  it('leaves the types still sent alone', () => {
    expect(isNotificationTypeEnabled(settings, 'session_complete')).toBe(true)
    expect(isNotificationTypeEnabled(settings, 'session_chat_integration')).toBe(true)
  })
})
