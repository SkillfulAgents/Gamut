import type { NotificationEvent, SessionSignal } from '../notification-event'
import type { ApnsDeviceRow } from './apns-device-service'
import { buildApnsAlertPush, buildApnsBackgroundPush, type ApnsRelayPush } from './apns-payload'

interface AndroidPush {
  platform: 'android'
  deviceToken: string
  kind: 'alert' | 'background'
  data: Record<string, string>
  expiration: number
}

export type MobileDelivery = { device: ApnsDeviceRow; push: ApnsRelayPush | AndroidPush }

/**
 * Recipient, preference and last-speaker checks have already run. iOS needs
 * a second, silent push to wake its widgets. A single data message wakes
 * Android for both tasks. Build that payload from routing ids alone.
 */
export function mobileDeliveries(
  event: NotificationEvent | SessionSignal,
  device: ApnsDeviceRow,
  alert: boolean,
  nowMs = Date.now(),
): MobileDelivery[] {
  const visible = alert && 'notificationId' in event ? event : undefined
  if (device.platform !== 'android') {
    const background = buildApnsBackgroundPush(event, device, nowMs)
    if (!visible) return [{ device, push: background }]
    return [{ device, push: buildApnsAlertPush(visible, device, nowMs) }, { device, push: background }]
  }

  if (!device.workspaceTag) return []
  const data: Record<string, string> = {
    type: event.type,
    workspaceId: device.workspaceTag,
    agentSlug: event.agentSlug,
    sessionId: event.sessionId,
  }
  if (visible) {
    data.notificationId = visible.notificationId
    const review = visible.actionContext
    if (event.type === 'session_waiting' && review?.kind === 'proxy_review' && typeof review.reviewId === 'string') {
      data.reviewId = review.reviewId
    }
  }
  return [{
    device,
    push: {
      platform: 'android',
      deviceToken: device.token,
      kind: visible ? 'alert' : 'background',
      data,
      expiration: Math.floor(nowMs / 1000) + (event.type === 'session_waiting' ? 300 : 3600),
    },
  }]
}
