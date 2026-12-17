/**
 * `/api/webhook-relay`: how this host receives webhooks.
 *
 * - GET: whether it can, and through which relay (everyone; the notification
 *   stream carries changes as `webhook_relay_changed`).
 * - Admins, for Settings → Webhook Relay:
 *   GET /settings: the relay in use, where that came from, its health, and
 *   what would stop receiving if it changed;
 *   PUT /settings: choose the relay, which switches the running one;
 *   POST /test: whether the local relay's public URL reaches its listener.
 */
import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { trackServerEvent } from '@shared/lib/analytics/server-analytics'
import { countIntegrationsWithWebhooks } from '@shared/lib/agent-integrations/relay-transport'
import { countRelayEndpointTriggers } from '@shared/lib/services/webhook-trigger-service'
import { getWebhookRelay, toWebhookRelayStatus } from '@shared/lib/webhook-relay'
import {
  WebhookRelaySettingError,
  describeWebhookRelaySettings,
  saveWebhookRelaySettings,
  testWebhookRelayUrl,
} from '@shared/lib/webhook-relay/admin'
import { updateWebhookRelaySettingsRequestSchema } from '@shared/lib/webhook-relay/settings-schema'
import { Authenticated, IsAdmin } from '../middleware/auth'

const webhookRelay = new Hono()

webhookRelay.use('*', Authenticated())

webhookRelay.get('/', (c) => {
  const relay = getWebhookRelay()
  return c.json(toWebhookRelayStatus(relay.snapshot(), relay.kind))
})

async function settingsResponse() {
  const [webhookTriggers, integrations] = await Promise.all([countRelayEndpointTriggers(), countIntegrationsWithWebhooks()])
  return describeWebhookRelaySettings({ webhookTriggers, integrations })
}

webhookRelay.get('/settings', IsAdmin(), async (c) => c.json(await settingsResponse()))

webhookRelay.put('/settings', IsAdmin(), zValidator('json', updateWebhookRelaySettingsRequestSchema), async (c) => {
  const requested = c.req.valid('json')
  try {
    const { changed } = await saveWebhookRelaySettings(requested)
    // No URL, port or address in the properties.
    if (changed) trackServerEvent('webhook_relay_changed', { provider: requested.provider })
  } catch (error) {
    if (error instanceof WebhookRelaySettingError) return c.json({ error: error.message }, error.statusCode)
    throw error
  }
  return c.json(await settingsResponse())
})

webhookRelay.post('/test', IsAdmin(), async (c) => c.json(await testWebhookRelayUrl()))

export default webhookRelay
