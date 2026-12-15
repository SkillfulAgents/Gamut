import { runOutsideAttribution } from '@shared/lib/platform-attribution'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { decodeOrgIdFromToken } from '@shared/lib/platform-auth/decode-org-id'
import { getPlatformAccessToken } from '@shared/lib/services/platform-auth-service'
import { SupabaseRealtimeClient } from '@shared/lib/services/supabase-realtime-client'
import {
  createPlatformWebhookEndpoint,
  disablePlatformWebhookEndpoint,
  listPlatformWebhookEvents,
  testPlatformWebhookFilter,
  updatePlatformWebhookEndpoint,
} from './platform-endpoints-client'
import { acknowledgePlatformRelayEvents, claimPlatformRelayEvents } from './platform-relay-client'
import { PlatformWebhookRelayService } from './platform-webhook-relay-service'
import { describeWebhookRelayUnavailable } from './errors'
import type { WebhookRelayService } from './types'
import { UnavailableWebhookRelayService } from './unavailable-webhook-relay-service'
import { createLocalWebhookRelay } from './local'
import { appRecordEndpointStore, disableLocalEndpoint } from './local/endpoint-store'
import { LOCAL_ENDPOINT_ID } from './local/endpoint-schema'
import { resolveWebhookRelay, type ResolvedWebhookRelay, type WebhookRelaySelection } from './selection'
import { SwitchableWebhookRelay } from './switchable-webhook-relay'
import { taskManager } from '@shared/lib/background-work'

export * from './types'
export { WebhookEndpointError, WebhookRelayUnavailableError, describeWebhookRelayUnavailable, isEndpointLimitError } from './errors'
export * from './status'

export { installWebhookInbound, type WebhookInbound } from './local'
export { SwitchableWebhookRelay } from './switchable-webhook-relay'

/** Which relay this host should run now: the environment's, the saved setting's, or the platform's. */
export async function resolveCurrentWebhookRelay(): Promise<ResolvedWebhookRelay> {
  const { getSettings } = await import('@shared/lib/config/settings')
  // The setting is validated as settings are read (config/settings.ts).
  return resolveWebhookRelay(process.env, (await getSettings()).webhookRelay)
}

/** The relay for a selection. */
function buildWebhookRelay(selection: WebhookRelaySelection): WebhookRelayService {
  switch (selection.provider) {
    case 'none':
      return new UnavailableWebhookRelayService('not_configured')
    case 'invalid':
      console.error(`[WebhookRelay] ${selection.error}; this host will not receive webhooks`)
      return new UnavailableWebhookRelayService('not_configured')
    case 'local':
      return createLocalWebhookRelay(selection.config)
    case 'platform':
      return createPlatformWebhookRelay()
  }
}

// One relay per host, which an admin can switch at runtime (Settings →
// Webhook Relay) unless WEBHOOK_RELAY_PROVIDER fixes it (selection.ts):
// - platform (the default): a build with a platform proxy gets the platform
//   relay, which goes available/unavailable as the platform connects and
//   disconnects; a build without one has no relay
// - local: this host receives webhooks itself, at a public URL
// - none: no relay
function createWebhookRelay(): SwitchableWebhookRelay {
  return new SwitchableWebhookRelay({
    resolve: resolveCurrentWebhookRelay,
    fallback: () => resolveWebhookRelay(process.env, undefined),
    build: buildWebhookRelay,
    disableLocal: async (id) => LOCAL_ENDPOINT_ID.test(id) && disableLocalEndpoint(appRecordEndpointStore(), id, new Date().toISOString()),
    registerTasks: (tasks) => {
      for (const task of tasks) taskManager().register(task)
    },
  })
}

function createPlatformWebhookRelay(): WebhookRelayService {
  if (!getPlatformProxyBaseUrl()) return new UnavailableWebhookRelayService('not_configured')
  return new PlatformWebhookRelayService({
    claim: claimPlatformRelayEvents,
    acknowledge: acknowledgePlatformRelayEvents,
    endpoints: {
      create: createPlatformWebhookEndpoint,
      update: updatePlatformWebhookEndpoint,
      disable: disablePlatformWebhookEndpoint,
      listEvents: listPlatformWebhookEvents,
      testFilter: testPlatformWebhookFilter,
    },
    getToken: () => getPlatformAccessToken(),
    // An org token claims per member (as `attribution.requiresActingMember()` decides).
    requiresMemberScope: (token) => decodeOrgIdFromToken(token) !== null,
    createRealtime: () => new SupabaseRealtimeClient(),
    detach: runOutsideAttribution,
  })
}

// Persists across hot reloads, like the other host-wide managers.
const globalForRelay = globalThis as unknown as { webhookRelay: SwitchableWebhookRelay | undefined }

/** The host's relay, for features: mint endpoints, register consumers, read its status. */
export function getWebhookRelay(): WebhookRelayService {
  return switchableWebhookRelay()
}

/** The same relay, for what manages it (Settings → Webhook Relay): which one runs, and switching it. */
export function switchableWebhookRelay(): SwitchableWebhookRelay {
  globalForRelay.webhookRelay ??= createWebhookRelay()
  return globalForRelay.webhookRelay
}

/**
 * Why `what` can't be used on this host right now, or null when webhooks can
 * be received. Every "are webhooks available" decision goes through the
 * relay's snapshot, never a platform-token check of its own.
 */
export function webhooksUnavailableMessage(what: string): string | null {
  const { unavailableReason } = getWebhookRelay().snapshot()
  return unavailableReason ? describeWebhookRelayUnavailable(what, unavailableReason) : null
}
