import { Hono } from 'hono'
import { toWebhookRelayStatus } from '@shared/lib/webhook-relay'
import { webhookRelayAccess } from '@shared/lib/webhook-relay/relay-access'
import { Authenticated } from '../middleware/auth'

const webhookRelay = new Hono()

webhookRelay.use('*', Authenticated())

// GET /api/webhook-relay - whether this host can receive webhooks, and how.
// Changes arrive on the notification stream as `webhook_relay_changed`.
webhookRelay.get('/', async (c) => c.json(toWebhookRelayStatus(await webhookRelayAccess().snapshot())))

export default webhookRelay
