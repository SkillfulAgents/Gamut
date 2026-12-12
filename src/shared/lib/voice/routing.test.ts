import { describe, expect, it } from 'vitest'
import { defaultTtsVoice, patchVoiceSettings, personalTtsVoice, voiceRouting } from './routing'

describe('upgrading single-provider voice settings', () => {
  it('keeps workspace and personal voices on their original connection, even with a shared catalogue', () => {
    const legacy = { sttProvider: 'platform', ttsVoice: 'marin' } as const
    const user = { ttsVoice: 'cedar' }
    expect(voiceRouting(legacy)).toEqual({ stt: 'platform', tts: 'platform', conversation: 'platform' })
    expect(personalTtsVoice(legacy, user)).toBe('cedar')

    const switched = patchVoiceSettings(legacy, { routing: { tts: 'openai' } })
    expect(defaultTtsVoice(switched)).toBeUndefined()
    expect(personalTtsVoice(switched, user)).toBeUndefined()
    const edited = patchVoiceSettings(switched, { ttsVoice: 'ash' })
    const restored = patchVoiceSettings(edited, { routing: { tts: 'platform' } })
    expect(defaultTtsVoice(restored)).toBe('marin')
    expect(personalTtsVoice(restored, user)).toBe('cedar')
    expect(defaultTtsVoice(patchVoiceSettings(restored, { routing: { tts: 'openai' } }))).toBe('ash')
  })
})
