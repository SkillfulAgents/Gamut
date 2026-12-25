import { defineFixedWindow } from '@shared/lib/app-state/fixed-window'
import { runOutsideAttribution } from '@shared/lib/platform-attribution'
import type { LocalWebhookRelayConfig } from './config'
import { appRecordEndpointStore } from './endpoint-store'
import { webhookInbound } from './inbound'
import { LocalWebhookRelayService } from './local-webhook-relay-service'
import { botFrameworkSigningKeys } from './microsoft-teams'
import { appStateUrlProbes } from './probe'

export { LocalWebhookRelayService } from './local-webhook-relay-service'
export { installWebhookInbound, webhookInbound, type WebhookInbound } from './inbound'
export type { LocalWebhookRelayConfig } from './config'

/** Deliveries one endpoint is admitted per minute, as on the platform. */
const endpointDeliveries = defineFixedWindow({ name: 'rate:webhook-relay-endpoint', limit: 120, windowMs: 60_000 })

export function createLocalWebhookRelay(config: LocalWebhookRelayConfig): LocalWebhookRelayService {
  return new LocalWebhookRelayService(config, {
    store: appRecordEndpointStore(),
    inbound: webhookInbound(),
    teamsKeys: botFrameworkSigningKeys(),
    probes: appStateUrlProbes,
    admit: async (endpointId) => (await endpointDeliveries.hit(endpointDeliveries.key(endpointId))).admitted,
    detach: runOutsideAttribution,
  })
}
