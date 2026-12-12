import { z } from 'zod'
import { LEGACY_VOICE_PROVIDERS, STT_PROVIDERS, TTS_PROVIDERS, LIVE_PROVIDERS, VOICE_PROVIDERS, type VoiceProvider } from './provider-types'

// Connection ids are the existing provider ids. Each has one credential source.
// Chained is an engine in the app, composing the two selected speech services.
export const voiceRoutingSchema = z.object({
  stt: z.enum(STT_PROVIDERS).nullable(),
  tts: z.enum(TTS_PROVIDERS).nullable(),
  conversation: z.enum([...LIVE_PROVIDERS, 'chained']).nullable(),
}).strict()
export type VoiceRouting = z.infer<typeof voiceRoutingSchema>

export const voiceSettingsPatchSchema = z.object({
  routing: voiceRoutingSchema.partial(),
  // A single-provider write from an older client or platform setup.
  sttProvider: z.enum(LEGACY_VOICE_PROVIDERS),
  // The active connection's default. The host validates it against its catalogue.
  ttsVoice: z.string().min(1),
}).partial().strict()

/** What one connection keeps besides its key (`PUT /api/voice/connections/:id` writes it). */
export const voiceConnectionSettingsSchema = z.object({
  // Its default read-aloud voice, for when it is the one reading aloud.
  ttsVoice: z.string().optional(),
})
export type VoiceConnectionSettings = z.infer<typeof voiceConnectionSettingsSchema>

export const voiceSettingsSchema = z.object({
  routing: voiceRoutingSchema,
  connections: z.partialRecord(z.enum(VOICE_PROVIDERS), voiceConnectionSettingsSchema),
  // Original owner of personal picks stored before connection-specific voices.
  legacyTtsProvider: z.enum(TTS_PROVIDERS),
  // Pre-routing settings, also projected for clients that only know these fields.
  sttProvider: z.enum(LEGACY_VOICE_PROVIDERS),
  ttsVoice: z.string(),
}).partial()
export type VoiceSettings = z.infer<typeof voiceSettingsSchema>

export function voiceRouting(voice?: VoiceSettings): VoiceRouting {
  if (voice?.routing) return voice.routing
  const provider = voice?.sttProvider ?? null
  return { stt: provider, tts: provider, conversation: provider === 'deepgram' ? 'chained' : provider }
}

// The shipped iOS chained engine speaks only the two Deepgram socket protocols.
export function supportsLegacyChainedCall({ stt, tts }: VoiceRouting) {
  return stt === 'deepgram' && tts === 'deepgram'
}

export function defaultTtsVoice(voice?: VoiceSettings) {
  const { tts } = voiceRouting(voice)
  return tts ? voice?.connections?.[tts]?.ttsVoice ?? voice?.ttsVoice : undefined
}

/** A partial routing edit pins the other two choices, even on the first edit after upgrade. */
export function patchVoiceSettings(current: VoiceSettings = {}, patch: z.infer<typeof voiceSettingsPatchSchema>): VoiceSettings {
  const previous = voiceRouting(current)
  const routing = patch.sttProvider && !patch.routing
    ? voiceRouting({ sttProvider: patch.sttProvider })
    : { ...previous, ...patch.routing }
  const connections = { ...current.connections }
  if (previous.tts && current.ttsVoice) connections[previous.tts] = { ...connections[previous.tts], ttsVoice: current.ttsVoice }
  if (routing.tts && patch.ttsVoice) connections[routing.tts] = { ...connections[routing.tts], ttsVoice: patch.ttsVoice }
  return {
    routing, connections,
    legacyTtsProvider: current.legacyTtsProvider ?? previous.tts ?? undefined,
  }
}

/**
 * One connection's own settings changed. The stored settings are brought to
 * the routed shape first, as a routing edit does, so the legacy flat voice
 * cannot later overwrite what this save wrote.
 */
export function patchVoiceConnection(current: VoiceSettings | undefined, id: VoiceProvider, patch: VoiceConnectionSettings): VoiceSettings {
  const next = patchVoiceSettings(current, {})
  return { ...next, connections: { ...next.connections, [id]: { ...next.connections?.[id], ...patch } } }
}

/** Keep the wire projection flat for existing admin clients. */
export function publicVoiceSettings(voice?: VoiceSettings) {
  const routing = voiceRouting(voice)
  return { routing, sttProvider: routing.stt ?? undefined, ttsVoice: defaultTtsVoice(voice) }
}

export const personalVoicesSchema = z.partialRecord(z.enum(TTS_PROVIDERS), z.string().min(1))
type PersonalVoices = { ttsVoice?: string; ttsVoices?: z.infer<typeof personalVoicesSchema> }

/** No user-row migration. A legacy pick follows the connection in use before the first switch. */
export function personalVoices(voice: VoiceSettings | undefined, own?: PersonalVoices) {
  const owner = voice?.legacyTtsProvider ?? voiceRouting(voice).tts
  if (owner && own?.ttsVoice) return { [owner]: own.ttsVoice, ...own.ttsVoices }
  return own?.ttsVoices ?? {}
}

export function personalTtsVoice(voice: VoiceSettings | undefined, own?: PersonalVoices) {
  const { tts } = voiceRouting(voice)
  return tts ? personalVoices(voice, own)[tts] : undefined
}
