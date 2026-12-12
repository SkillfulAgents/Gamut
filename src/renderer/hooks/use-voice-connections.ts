import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import type { VoiceProvider } from '@shared/lib/voice/provider-types'
import type { VoiceAvatarCatalog, VoiceConnectionSave, VoiceConnectionView, VoiceConnectionsResponse } from '@shared/lib/voice/connection-types'

export const VOICE_CONNECTIONS_QUERY_KEY = ['voice-connections']

/** Settings → Voice's connections (admin only): what each can take now, and where its key comes from. */
export function useVoiceConnections({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<VoiceConnectionsResponse>({
    queryKey: VOICE_CONNECTIONS_QUERY_KEY,
    enabled,
    queryFn: async () => {
      const res = await apiFetch('/api/voice/connections')
      if (!res.ok) throw new Error(`Voice connections could not be loaded (${res.status}).`)
      return res.json() as Promise<VoiceConnectionsResponse>
    },
  })
}

const avatarKey = (id: VoiceProvider) => ['voice-avatars', id]

/** Loaded only while a configured video connection is expanded. */
export function useVoiceAvatars(id: VoiceProvider) {
  return useQuery<VoiceAvatarCatalog>({
    queryKey: avatarKey(id),
    queryFn: async () => {
      const response = await apiFetch(`/api/voice/connections/${id}/avatars`)
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Could not load avatars.')
      return data
    },
    // Share the in-flight lookup across remounts, but drop the catalog on close.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })
}

/**
 * Save one connection's settings. The host checks them first (a new key is
 * tried with the vendor); a refusal rejects with the host's own message.
 */
export function useSaveVoiceConnection() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, save }: { id: VoiceProvider; save: VoiceConnectionSave }) => {
      const res = await apiFetch(`/api/voice/connections/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(save),
      })
      const body = await res.json().catch(() => null) as (VoiceConnectionView & { error?: string }) | null
      if (!res.ok) throw new Error(body?.error ?? `Could not save the connection (${res.status}).`)
      return body as VoiceConnectionView
    },
    onSuccess: (connection, { id, save }) => {
      if (save.apiKey !== undefined && connection.avatar !== undefined) {
        void queryClient.resetQueries({ queryKey: avatarKey(id) })
      }
      void queryClient.invalidateQueries({ queryKey: VOICE_CONNECTIONS_QUERY_KEY })
      // What members can use (dictation, voices) and the settings' key status follow the save.
      void queryClient.invalidateQueries({ queryKey: ['voice-configured'] })
      void queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
  })
}
