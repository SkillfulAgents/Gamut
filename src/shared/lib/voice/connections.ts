import { updateSettings, type AppSettings, type SettingsUpdate } from '../config/settings'
import type { VoiceConnectionView, VoiceRole } from './connection-types'
import { getVoiceProvider } from './index'
import { VoiceProviderError } from './provider-error'
import { LIVE_PROVIDERS, STT_PROVIDERS, TTS_PROVIDERS, VOICE_PROVIDERS, type VoiceProvider } from './provider-types'

/**
 * Settings → Voice's connections, as the LLM connections work: one listing,
 * and one save that each provider checks with its own schema before anything
 * is stored. The routes (`src/api/routes/voice-connections.ts`) only carry them.
 */

const ROLE_PROVIDERS: Record<VoiceRole, readonly VoiceProvider[]> = {
  stt: STT_PROVIDERS,
  tts: TTS_PROVIDERS,
  conversation: LIVE_PROVIDERS,
}

/** The roles a connection can take at all. */
export function voiceRolesOf(id: VoiceProvider): VoiceRole[] {
  return (Object.keys(ROLE_PROVIDERS) as VoiceRole[]).filter((role) => ROLE_PROVIDERS[role].includes(id))
}

export function voiceConnectionView(id: VoiceProvider, settings: AppSettings): VoiceConnectionView {
  return getVoiceProvider(id).connectionView(settings, voiceRolesOf(id))
}

export function voiceConnectionViews(settings: AppSettings): VoiceConnectionView[] {
  return VOICE_PROVIDERS.map((id) => voiceConnectionView(id, settings))
}

/**
 * Check a save with the connection's provider (its schema, then a new key
 * tried against the vendor), then write it in one settings compare-and-set.
 * Throws a VoiceProviderError with what to tell the person when it is refused.
 */
export async function saveVoiceConnection(id: VoiceProvider, raw: unknown): Promise<SettingsUpdate> {
  const provider = getVoiceProvider(id)
  const input = provider.connectionSaveSchema.safeParse(raw)
  if (!input.success) throw new VoiceProviderError(`Those settings do not apply to ${provider.name}.`, 400)
  const write = await provider.prepareConnectionSave(input.data)
  let problem: string | undefined
  const update = await updateSettings((draft) => {
    problem = write(draft)
    if (problem) return false
  })
  // Assigned inside the callback, which TypeScript's flow analysis does not follow.
  const refusal = problem as string | undefined
  if (refusal) throw new VoiceProviderError(refusal, 400)
  return update
}
