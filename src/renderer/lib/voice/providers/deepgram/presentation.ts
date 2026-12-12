import type { VoiceProviderOption, VoiceProviderKeyConfig } from '../../contracts/presentation'

export const deepgramOption: VoiceProviderOption = {
  value: 'deepgram', label: 'Deepgram',
  models: { stt: 'Nova 3', tts: 'Aura 2' },
  docsUrl: 'https://developers.deepgram.com/docs/models-languages-overview',
  note: 'Lowest latency (~200ms). 47 languages supported.',
}
export const deepgramKeyConfig: VoiceProviderKeyConfig = {
  envVar: 'DEEPGRAM_API_KEY', placeholder: 'Enter your Deepgram API key',
  apiKeyField: 'deepgramApiKey', statusField: 'deepgram',
  dashboardUrl: 'https://console.deepgram.com/', dashboardLabel: 'Deepgram Console',
}
