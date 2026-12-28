/**
 * Which webhook relay this host uses. The deployment's environment decides
 * when it says anything; otherwise the setting an admin saved in Settings →
 * Webhook Relay; otherwise the platform relay.
 *
 *   WEBHOOK_RELAY_PROVIDER    platform | local | none; set, it overrides the setting whole
 *   WEBHOOK_RELAY_PUBLIC_URL  local: the public URL that reaches this host
 */

import { z } from 'zod'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { parsePublicUrl, type LocalWebhookRelayConfig } from './local/config'
import { webhookRelayProviderSchema, type WebhookRelayProvider, type WebhookRelaySettings, type WebhookRelaySource } from './settings-schema'

export type WebhookRelaySelection =
  | { provider: 'platform' }
  | { provider: 'none' }
  | { provider: 'local'; config: LocalWebhookRelayConfig }
  /** Asked for a relay that can't be set up as configured; `error` says why. */
  | { provider: 'invalid'; asked: WebhookRelayProvider; error: string }

export interface ResolvedWebhookRelay {
  source: WebhookRelaySource
  selection: WebhookRelaySelection
}

const optional = (schema: z.ZodType) => z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), schema)

const envSchema = z.object({
  WEBHOOK_RELAY_PROVIDER: optional(z.string().trim().toLowerCase().pipe(webhookRelayProviderSchema).optional()),
  WEBHOOK_RELAY_PUBLIC_URL: optional(z.string().trim().optional()),
})

/** Whether the environment chooses the relay, so the setting can't. */
export function environmentChoosesRelay(env: Record<string, string | undefined>): boolean {
  return typeof env.WEBHOOK_RELAY_PROVIDER === 'string' && env.WEBHOOK_RELAY_PROVIDER.trim() !== ''
}

function localSelection(asked: string | undefined, missingUrl: string): WebhookRelaySelection {
  if (!asked) return { provider: 'invalid', asked: 'local', error: missingUrl }
  const publicUrl = parsePublicUrl(asked)
  return publicUrl.ok
    ? { provider: 'local', config: { publicUrl: publicUrl.url } }
    : { provider: 'invalid', asked: 'local', error: publicUrl.error }
}

/** The relay the environment asks for, or null when it doesn't choose one. */
export function webhookRelaySelectionFromEnv(env: Record<string, string | undefined>): WebhookRelaySelection | null {
  if (!environmentChoosesRelay(env)) return null
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const asked = webhookRelayProviderSchema.safeParse(env.WEBHOOK_RELAY_PROVIDER?.trim().toLowerCase())
    return {
      provider: 'invalid',
      asked: asked.success ? asked.data : 'none',
      error: `Invalid webhook relay settings: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    }
  }
  const values = parsed.data as { WEBHOOK_RELAY_PROVIDER: WebhookRelayProvider; WEBHOOK_RELAY_PUBLIC_URL?: string }
  if (values.WEBHOOK_RELAY_PROVIDER !== 'local') return { provider: values.WEBHOOK_RELAY_PROVIDER }
  return localSelection(
    values.WEBHOOK_RELAY_PUBLIC_URL,
    'WEBHOOK_RELAY_PROVIDER=local needs WEBHOOK_RELAY_PUBLIC_URL, the public URL that reaches this host',
  )
}

/** The relay a saved setting asks for. */
export function webhookRelaySelectionFromSettings(settings: WebhookRelaySettings): WebhookRelaySelection {
  if (settings.provider !== 'local') return { provider: settings.provider }
  return localSelection(settings.publicUrl, 'This host receiving webhooks needs the public URL that reaches it')
}

/** The relay this host should run now, and where that came from. */
export function resolveWebhookRelay(env: Record<string, string | undefined>, settings: WebhookRelaySettings | undefined): ResolvedWebhookRelay {
  const fromEnv = webhookRelaySelectionFromEnv(env)
  if (fromEnv) return { source: 'environment', selection: fromEnv }
  if (settings) return { source: 'settings', selection: webhookRelaySelectionFromSettings(settings) }
  return { source: 'default', selection: { provider: 'platform' } }
}

/** Whether this selection builds a relay, independent of its connection. */
export function webhookRelayConfiguredFrom(settings: WebhookRelaySettings | undefined): boolean {
  const { selection } = resolveWebhookRelay(process.env, settings)
  return selection.provider === 'local' || (selection.provider === 'platform' && !!getPlatformProxyBaseUrl())
}

/** Whether two selections build the same relay, so a change between them needs no switch. */
export function sameSelection(a: WebhookRelaySelection, b: WebhookRelaySelection): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
