/**
 * `/hooks/<id>`: third-party webhooks, for a host that receives them itself
 * (Settings → Webhook Relay, "This host"). Outside `/api` because it is what
 * the internet posts to: the unguessable id is the URL's credential, and the
 * relay checks each delivery's signature. No session or bearer applies, so
 * nothing else may be mounted here. While another relay runs, every id is
 * answered 404, as an unknown one is.
 */
import { Hono } from 'hono'
import { switchableWebhookRelay } from '@shared/lib/webhook-relay'

const hooks = new Hono()

hooks.all('/*', (c) => switchableWebhookRelay().handleRequest(c.req.raw))

export default hooks
