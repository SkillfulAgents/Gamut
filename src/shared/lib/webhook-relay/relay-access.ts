import { getWebhookRelay } from './index'
import type { RelayEndpoint, RelayEndpointChanges, RelayEndpointSpec, RelayScope, WebhookRelaySnapshot } from './types'

/**
 * The webhook relay's status and its endpoint provisioning, for a caller that
 * may not run in the process that runs the relay, such as an API route.
 * Arguments and results are plain data, so a call can cross processes. An
 * endpoint call rejects with what the relay rejects with.
 *
 * Where the relay runs in the caller's process, they go straight to it. A
 * deployment whose callers run elsewhere passes its own to
 * `setWebhookRelayAccess` at boot.
 */
export interface WebhookRelayAccess {
  snapshot(): Promise<WebhookRelaySnapshot>
  createEndpoint(scope: RelayScope, spec: RelayEndpointSpec): Promise<RelayEndpoint>
  updateEndpoint(scope: RelayScope, endpointId: string, changes: RelayEndpointChanges): Promise<RelayEndpoint>
  disableEndpoint(scope: RelayScope, endpointId: string): Promise<void>
}

export const localWebhookRelayAccess: WebhookRelayAccess = {
  snapshot: async () => getWebhookRelay().snapshot(),
  createEndpoint: (scope, spec) => getWebhookRelay().createEndpoint(scope, spec),
  updateEndpoint: (scope, endpointId, changes) => getWebhookRelay().updateEndpoint(scope, endpointId, changes),
  disableEndpoint: (scope, endpointId) => getWebhookRelay().disableEndpoint(scope, endpointId),
}
let current: WebhookRelayAccess = localWebhookRelayAccess

/** Set once at boot by a deployment with its own. A test passes null to go back to the local one. */
export function setWebhookRelayAccess(access: WebhookRelayAccess | null): void {
  current = access ?? localWebhookRelayAccess
}

export function webhookRelayAccess(): WebhookRelayAccess {
  return current
}
