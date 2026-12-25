import { apiFetch } from '@renderer/lib/api'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { WebhookRelayStatus } from '@shared/lib/webhook-relay/status'
import type {
  WebhookRelaySettings,
  WebhookRelaySettingsResponse,
  WebhookRelayUrlTestResult,
} from '@shared/lib/webhook-relay/settings-schema'

export const WEBHOOK_RELAY_QUERY_KEY = ['webhook-relay'] as const
export const WEBHOOK_RELAY_SETTINGS_QUERY_KEY = ['webhook-relay', 'settings'] as const

/**
 * Whether this host can receive webhooks, and how. The notification stream's
 * `webhook_relay_changed` event keeps it current.
 */
export function useWebhookRelay() {
  return useQuery<WebhookRelayStatus>({
    queryKey: WEBHOOK_RELAY_QUERY_KEY,
    queryFn: async () => {
      const res = await apiFetch('/api/webhook-relay')
      if (!res.ok) throw new Error('Failed to fetch webhook relay status')
      return res.json()
    },
  })
}

async function readError(res: Response, fallback: string): Promise<Error> {
  const body = await res.json().catch(() => null) as { error?: string } | null
  return new Error(body?.error ?? fallback)
}

/** Settings → Webhook Relay (admins): the relay in use, where that came from, and what depends on it. */
export function useWebhookRelaySettings() {
  return useQuery<WebhookRelaySettingsResponse>({
    queryKey: WEBHOOK_RELAY_SETTINGS_QUERY_KEY,
    queryFn: async () => {
      const res = await apiFetch('/api/webhook-relay/settings')
      if (!res.ok) throw await readError(res, 'Could not load the webhook relay settings')
      return res.json()
    },
  })
}

/** Saves the relay choice; the server switches the running relay before it answers. */
export function useSaveWebhookRelaySettings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (settings: WebhookRelaySettings): Promise<WebhookRelaySettingsResponse> => {
      const res = await apiFetch('/api/webhook-relay/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })
      if (!res.ok) throw await readError(res, 'The change did not save')
      return res.json()
    },
    onSuccess: (next) => {
      queryClient.setQueryData(WEBHOOK_RELAY_SETTINGS_QUERY_KEY, next)
      queryClient.setQueryData(WEBHOOK_RELAY_QUERY_KEY, next.status)
      void queryClient.invalidateQueries({ queryKey: ['webhook-trigger'] })
      void queryClient.invalidateQueries({ queryKey: ['webhook-triggers'] })
    },
  })
}

/** Whether the public URL reaches this host's listener, checked from the server. */
export function useTestWebhookRelayUrl() {
  return useMutation({
    mutationFn: async (): Promise<WebhookRelayUrlTestResult> => {
      const res = await apiFetch('/api/webhook-relay/test', { method: 'POST' })
      if (!res.ok) throw await readError(res, 'Could not test the public URL')
      return res.json()
    },
  })
}
