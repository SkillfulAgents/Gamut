// Shared by the settings schema and pickers. The host registry checks each list
// against the corresponding implementation contract.
export const LEGACY_VOICE_PROVIDERS = ['deepgram', 'openai', 'platform'] as const
export const STT_PROVIDERS = LEGACY_VOICE_PROVIDERS
export const TTS_PROVIDERS = LEGACY_VOICE_PROVIDERS
export const LIVE_PROVIDERS = ['openai', 'platform'] as const
export const VOICE_PROVIDERS = [...new Set([...STT_PROVIDERS, ...TTS_PROVIDERS, ...LIVE_PROVIDERS])]
export type VoiceProvider = typeof VOICE_PROVIDERS[number]
