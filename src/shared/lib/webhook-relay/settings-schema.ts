import { z } from 'zod'
import type { WebhookRelayStatus } from './status'

export const WEBHOOK_RELAY_PROVIDERS = ['platform', 'local', 'none'] as const
export const webhookRelayProviderSchema = z.enum(WEBHOOK_RELAY_PROVIDERS)
/**
 * - platform: the Gamut platform receives webhooks and queues them for this host
 * - local: this host receives them itself, at a public URL that reaches its listener
 * - none: this host receives none
 */
export type WebhookRelayProvider = z.infer<typeof webhookRelayProviderSchema>

/**
 * `settings.webhookRelay`: the relay an admin chose in Settings → Webhook
 * Relay. Absent means the platform relay. `WEBHOOK_RELAY_PROVIDER` in the
 * environment overrides it whole (selection.ts).
 */
export const webhookRelaySettingsSchema = z.object({
  provider: webhookRelayProviderSchema,
  /** local: the public URL that reaches the listener; endpoints are `<public URL>/hooks/<id>`. */
  publicUrl: z.string().trim().min(1).max(2048).optional(),
  /** local: the listener's port, where it opens one. */
  port: z.number().int().min(1).max(65535).optional(),
  /** local: the address the listener binds. */
  host: z.string().trim().min(1).max(255).optional(),
}).strict()

export type WebhookRelaySettings = z.infer<typeof webhookRelaySettingsSchema>

/** `PUT /api/webhook-relay/settings`. */
export const updateWebhookRelaySettingsRequestSchema = webhookRelaySettingsSchema

/** Where the relay in use came from. */
export type WebhookRelaySource = 'environment' | 'settings' | 'default'

/** What `GET /api/webhook-relay/settings` answers (admins). */
export interface WebhookRelaySettingsResponse {
  status: WebhookRelayStatus
  /** The last failure, for admins only: it can carry a provider's response text. */
  lastError: string | null
  /** The relay asked for, wherever it came from. */
  provider: WebhookRelayProvider
  source: WebhookRelaySource
  /** Why the configured relay can't be set up, when it can't (the host then has none). */
  configError: string | null
  /** The local relay's settings in effect, or what was last saved for it. */
  local: {
    publicUrl: string | null
    port: number
    host: string
  }
  /** How this deployment serves the local relay's routes: on a port of its own, or on the app's own address. */
  listener: {
    mode: 'port' | 'mounted'
    /** Where it is accepting connections, while it is. */
    address: { host: string; port: number } | null
  }
  /** Whether this build has a platform to receive through, and whether it is connected. */
  platform: { configured: boolean; connected: boolean }
  /** What would stop receiving if the relay changed: their URLs belong to the relay that minted them. */
  dependents: { webhookTriggers: number; integrations: number }
}

/** `POST /api/webhook-relay/test`: whether the public URL reaches this host's listener. */
export type WebhookRelayUrlTestResult =
  | { ok: true; url: string; latencyMs: number }
  | { ok: false; url: string; reason: 'not_local' | 'listener_down' | 'unreachable' | 'timeout' | 'other_host' | 'unexpected_status'; detail: string }
