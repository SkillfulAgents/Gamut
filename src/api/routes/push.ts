/**
 * Web Push subscriptions and native phone registration
 *
 * Devices (installed PWAs) register their PushSubscription here; the
 * WebPushChannel delivers to every stored row. See
 * src/shared/lib/notifications/channels/web-push-channel.ts.
 */

import { Hono } from 'hono'
import { getViewerUserId } from '@shared/lib/auth/ownership'
import { getOrCreateVapidKeys } from '@shared/lib/notifications/push/vapid-keys'
import {
  upsertPushSubscription,
  deletePushSubscriptionByEndpoint,
} from '@shared/lib/notifications/push/push-subscription-service'
import {
  pushSubscribeRequestSchema,
  pushUnsubscribeRequestSchema,
} from '@shared/lib/notifications/push/push-subscription-schema'
import {
  upsertApnsDevice,
  deleteApnsDeviceByToken,
} from '@shared/lib/notifications/push/apns-device-service'
import { getApnsRelayConfig } from '@shared/lib/config/settings'
import { apnsDeviceRegisterRequestSchema, canonicalDeviceToken } from '@shared/lib/notifications/push/apns-device-schema'
import { Authenticated, getRequestDeviceId } from '../middleware/auth'

const pushRouter = new Hono()

pushRouter.use('*', Authenticated())

// GET /api/push/vapid-public-key - the applicationServerKey for pushManager.subscribe()
pushRouter.get('/vapid-public-key', async (c) => {
  const { publicKey } = await getOrCreateVapidKeys()
  return c.json({ publicKey })
})

// POST /api/push/subscriptions - register/refresh this device's subscription (upsert by endpoint)
pushRouter.post('/subscriptions', async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const parsed = pushSubscribeRequestSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid subscription payload' }, 400)
  }

  // Owner of the subscription row: user id in auth mode (Authenticated()
  // guarantees the context user), null for the single local user.
  const ownerUserId = getViewerUserId(c)

  const { subscription, origin, deviceName } = parsed.data
  const stored = await upsertPushSubscription({
    endpoint: subscription.endpoint,
    p256dh: subscription.keys.p256dh,
    auth: subscription.keys.auth,
    origin,
    userId: ownerUserId,
    deviceName: deviceName ?? null,
  })
  if (!stored) {
    return c.json({ error: 'Too many push subscriptions for this account' }, 429)
  }

  return c.json({ success: true })
})

// DELETE /api/push/subscriptions - remove this device's subscription (scoped to its owner)
pushRouter.delete('/subscriptions', async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const parsed = pushUnsubscribeRequestSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid unsubscribe payload' }, 400)
  }

  const deleted = await deletePushSubscriptionByEndpoint(
    parsed.data.endpoint,
    getViewerUserId(c) ?? undefined
  )
  if (!deleted) {
    return c.json({ error: 'Subscription not found' }, 404)
  }
  return c.body(null, 204)
})

// Polling remains the source of alerts on an old or disabled relay and
// until the relay can authenticate to Firebase. No device token, cookies
// or workspace information are needed for the capability check.
async function androidRelayAvailable(): Promise<boolean> {
  try {
    const { url } = await getApnsRelayConfig()
    if (!url) return false
    const response = await fetch(`${url}/capabilities/android`, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    })
    await response.body?.cancel()
    return response.status === 204
  } catch {
    return false
  }
}

// POST /api/push/devices - one registration and rotation path for APNs and FCM.
pushRouter.post('/devices', async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const parsed = apnsDeviceRegisterRequestSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid device payload' }, 400)
  }

  // Owner of the device row: user id in auth mode (Authenticated() guarantees
  // the context user), null for the single local user. The mobile device
  // family id ties the token to pairing so origin-device alert routing works;
  // null for non-mobile sessions.
  const ownerUserId = getViewerUserId(c)
  const mobileDeviceId = getRequestDeviceId(c)

  const { token, environment, platform, deviceName, workspaceTag } = parsed.data
  if (platform === 'android') {
    // Only a paired mobile session can claim visible alerts. A browser
    // session has no device family and can never receive a claimed alert.
    if (!mobileDeviceId) return c.json({ error: 'Mobile pairing required' }, 403)
    if (!(await androidRelayAvailable())) {
      return c.json({ error: 'Android push unavailable' }, 503)
    }
  }
  const stored = await upsertApnsDevice({
    token,
    environment,
    userId: ownerUserId,
    mobileDeviceId,
    workspaceTag: workspaceTag ?? null,
    deviceName: deviceName ?? null,
    platform,
  })
  if (!stored) {
    return c.json({ error: 'Too many registered devices for this account' }, 429)
  }

  return c.json(platform === 'android' ? { success: true, platform } : { success: true })
})

// DELETE /api/push/devices/:token - remove this device's registration (scoped to its owner)
pushRouter.delete('/devices/:token', async (c) => {
  const deleted = await deleteApnsDeviceByToken(
    canonicalDeviceToken(c.req.param('token')),
    getViewerUserId(c) ?? undefined
  )
  if (!deleted) {
    return c.json({ error: 'Device not found' }, 404)
  }
  return c.body(null, 204)
})

export default pushRouter
