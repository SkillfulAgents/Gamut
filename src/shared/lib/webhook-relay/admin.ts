/**
 * What Settings → Webhook Relay reads and changes: the relay in use, where
 * that came from, its health, and the admin's choice. Changing the choice
 * saves it and switches the running relay (switchable-webhook-relay.ts).
 */

import { getSettings, updateSettings } from '@shared/lib/config/settings'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { getPlatformAccessToken } from '@shared/lib/services/platform-auth-service'
import { resolveCurrentWebhookRelay, switchableWebhookRelay } from './index'
import { DEFAULT_LOCAL_RELAY_HOST, DEFAULT_LOCAL_RELAY_PORT } from './local/config'
import { webhookInbound } from './local/inbound'
import { LocalWebhookRelayService } from './local/local-webhook-relay-service'
import { environmentChoosesRelay, webhookRelaySelectionFromSettings } from './selection'
import {
  webhookRelaySettingsSchema,
  type WebhookRelaySettings,
  type WebhookRelaySettingsResponse,
  type WebhookRelayUrlTestResult,
} from './settings-schema'
import { toWebhookRelayStatus } from './status'

/** A change Settings can't make, with the HTTP status to answer it with. */
export class WebhookRelaySettingError extends Error {
  constructor(message: string, readonly statusCode: 400 | 409) {
    super(message)
    this.name = 'WebhookRelaySettingError'
  }
}

export interface WebhookRelayDependents {
  webhookTriggers: number
  integrations: number
}

export async function describeWebhookRelaySettings(dependents: WebhookRelayDependents): Promise<WebhookRelaySettingsResponse> {
  const relay = switchableWebhookRelay()
  const resolved = relay.resolution() ?? await resolveCurrentWebhookRelay()
  const { selection } = resolved
  const savedLocal = (await getSettings()).webhookRelay
  const running = relay.current()
  const local = running instanceof LocalWebhookRelayService ? running : null
  const snapshot = relay.snapshot()
  return {
    status: toWebhookRelayStatus(snapshot, relay.kind),
    lastError: snapshot.lastError,
    provider: selection.provider === 'invalid' ? selection.asked : selection.provider,
    source: resolved.source,
    configError: selection.provider === 'invalid' ? selection.error : null,
    // What runs, else what was saved for it, so choosing "this host" again starts from it.
    local: selection.provider === 'local'
      ? { publicUrl: selection.config.publicUrl, port: selection.config.port, host: selection.config.host }
      : {
          publicUrl: savedLocal?.publicUrl ?? null,
          port: savedLocal?.port ?? DEFAULT_LOCAL_RELAY_PORT,
          host: savedLocal?.host ?? DEFAULT_LOCAL_RELAY_HOST,
        },
    listener: { mode: webhookInbound().mode, address: local?.listenerAddress() ?? null },
    platform: { configured: !!getPlatformProxyBaseUrl(), connected: !!(await getPlatformAccessToken()) },
    dependents,
  }
}

/**
 * Saves the admin's choice and switches the running relay to it. Refused
 * while the environment chooses the relay, and for a local relay without a
 * usable public URL.
 */
export async function saveWebhookRelaySettings(next: WebhookRelaySettings): Promise<{ changed: boolean }> {
  if (environmentChoosesRelay(process.env)) {
    throw new WebhookRelaySettingError('This deployment sets its webhook relay in WEBHOOK_RELAY_PROVIDER, so it can\'t be changed here.', 409)
  }
  const setting = webhookRelaySettingsSchema.parse(next)
  const selection = webhookRelaySelectionFromSettings(setting)
  if (selection.provider === 'invalid') throw new WebhookRelaySettingError(selection.error, 400)
  // Kept as asked, normalized: the URL as endpoints will carry it.
  const stored: WebhookRelaySettings = selection.provider === 'local'
    ? { ...setting, publicUrl: selection.config.publicUrl }
    : setting
  const { written, before: previous } = await updateSettings((draft, before) => {
    if (JSON.stringify(before.webhookRelay ?? null) === JSON.stringify(stored)) return false
    draft.webhookRelay = stored
  })
  const relay = switchableWebhookRelay()
  try {
    await relay.reconfigure()
    const status = relay.snapshot()
    if (status.unavailableReason === 'listener_unavailable') {
      throw new WebhookRelaySettingError(status.lastError ?? 'Cannot open the webhook listener.', 409)
    }
  } catch (error) {
    if (written) {
      const rollback = await updateSettings((draft, current) => {
        if (JSON.stringify(current.webhookRelay) !== JSON.stringify(stored)) return false
        draft.webhookRelay = previous.webhookRelay
      })
      if (rollback.written) await relay.reconfigure()
    }
    throw error
  }
  return { changed: written }
}

/** Whether the local relay's public URL reaches its listener. */
export async function testWebhookRelayUrl(): Promise<WebhookRelayUrlTestResult> {
  const running = switchableWebhookRelay().current()
  if (!(running instanceof LocalWebhookRelayService)) {
    return { ok: false, url: '', reason: 'not_local', detail: 'This host is not receiving webhooks at its own address.' }
  }
  return running.testPublicUrl()
}
