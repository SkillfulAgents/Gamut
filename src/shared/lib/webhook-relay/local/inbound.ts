/**
 * How a deployment serves the local relay's routes. By default the relay
 * opens a port of its own (listener.ts), apart from the app's API. A
 * deployment whose own HTTP entry is already public answers the routes there
 * instead: its entry point installs that once, before the relay starts.
 */

import { listenForWebhooks, type ListenForWebhooks } from './listener'

export interface WebhookInbound {
  /** port: a port of the relay's own, where its host and port apply; mounted: the deployment's own address. */
  readonly mode: 'port' | 'mounted'
  readonly listen: ListenForWebhooks
}

const OWN_PORT: WebhookInbound = { mode: 'port', listen: listenForWebhooks }

// On globalThis, so a module copy made by a hot reload sees what the entry point installed.
const globalForInbound = globalThis as unknown as { webhookInbound: WebhookInbound | undefined }

export function installWebhookInbound(inbound: WebhookInbound): void {
  globalForInbound.webhookInbound = inbound
}

export function webhookInbound(): WebhookInbound {
  return globalForInbound.webhookInbound ?? OWN_PORT
}
