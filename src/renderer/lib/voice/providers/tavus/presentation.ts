import type { VoiceProviderOption } from '../../contracts/presentation'

export const tavusOption: VoiceProviderOption = {
  value: 'tavus', label: 'Tavus', models: { conversation: 'Video avatar' },
  note: 'Tavus receives your microphone audio, recent conversation and agent replies. Your camera stays off.',
  keyEntry: {
    placeholder: 'Tavus API key',
    dashboardUrl: 'https://maker.tavus.io/dev/api-keys',
    dashboardLabel: 'Tavus Dashboard',
  },
}
