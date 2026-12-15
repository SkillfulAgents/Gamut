/**
 * The local webhook relay on Cloudflare. A Worker opens no port, and it is
 * public already, so the relay's routes are answered at the Worker's own
 * address: the Worker sends `/hooks/*` to the org's task manager object,
 * where the relay runs with the other background services, and the object
 * hands each request to the relay through what it installed here.
 *
 * Until the relay runs there (another relay is chosen, or none), the routes
 * answer 404, as an unknown endpoint does.
 */

import { installWebhookInbound } from '@shared/lib/webhook-relay/local/inbound'
import type { ListenOptions } from '@shared/lib/webhook-relay/local/listener'

/** The running relay's request handler in this isolate; a handle, not state another isolate needs. */
let answer: ListenOptions['handle'] | null = null

/** At boot, before the relay starts: the relay's routes are served here, not on a port. */
export function installCloudflareWebhookInbound(): void {
  installWebhookInbound({
    mode: 'mounted',
    listen: async ({ handle }) => {
      answer = handle
      return {
        host: 'worker',
        port: 0,
        close: async () => {
          if (answer === handle) answer = null
        },
      }
    },
  })
}

/** One request to the relay's routes, in the task manager object. */
export async function serveWebhook(request: Request): Promise<Response> {
  if (!answer) return Response.json({ message: 'Not found' }, { status: 404 })
  return answer(request)
}
