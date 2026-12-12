// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@renderer/test/test-utils'
import { OPENAI_TTS_VOICES } from '@shared/lib/voice/openai-voices'
import type { VoiceRouting } from '@shared/lib/voice/routing'
import { VoiceTab } from './voice-tab'

const state = {
  routing: undefined as VoiceRouting | undefined,
  isAuthMode: false,
  isAdmin: true,
  ttsConfigured: true,
  sttProvider: 'deepgram' as string | undefined,
  defaultVoice: undefined as string | undefined,
  userVoice: undefined as { ttsVoice?: string; ttsSpeed?: number; holdSound?: boolean; userMusic?: boolean } | undefined,
  platformConnected: false,
  openaiConfigured: true,
  userMusicSupported: true,
}
const VOICES = [
  { id: 'aura-2-thalia-en', label: 'Thalia', description: 'Clear' },
  { id: 'aura-2-luna-en', label: 'Luna', description: 'Friendly' },
  { id: 'aura-2-zeus-en', label: 'Zeus', description: 'Deep' },
]
const updateSettings = vi.fn()
const updateUserSettings = vi.fn()
const useSettingsCalls: ({ enabled?: boolean } | undefined)[] = []

vi.mock('@renderer/context/user-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/context/user-context')>()),
  useUser: () => ({ isAuthMode: state.isAuthMode, isAdmin: state.isAdmin }),
}))
vi.mock('@renderer/hooks/use-settings', () => ({
  useSettings: (options?: { enabled?: boolean }) => {
    useSettingsCalls.push(options)
    if (options?.enabled === false) return { data: undefined, isLoading: false }
    return {
      data: {
        voice: { routing: state.routing, sttProvider: state.sttProvider, ttsVoice: state.defaultVoice },
        apiKeyStatus: {
          deepgram: { isConfigured: true, source: 'settings' },
          openai: { isConfigured: state.openaiConfigured, source: state.openaiConfigured ? 'env' : 'none' },
        },
      },
      isLoading: false,
    }
  },
  useUpdateSettings: () => ({ mutate: updateSettings, mutateAsync: updateSettings }),
}))
vi.mock('@renderer/hooks/use-user-settings', () => ({
  useUserSettings: () => ({ data: { voice: state.userVoice }, isLoading: false }),
  useUpdateUserSettings: () => ({ mutate: updateUserSettings }),
}))
vi.mock('@renderer/hooks/use-voice-input', () => ({
  useIsTtsConfigured: () => state.ttsConfigured,
  useVoiceConversationEngine: () => (state.sttProvider === 'openai' || state.sttProvider === 'platform') ? 'openai-live' : state.ttsConfigured ? 'chained' : null,
  // What the member-readable endpoint reports: the provider's voices and the
  // deployment default among them.
  useTtsVoices: () => ({ voices: (state.sttProvider === 'openai' || state.sttProvider === 'platform') ? OPENAI_TTS_VOICES : VOICES, defaultVoice: state.defaultVoice ?? ((state.sttProvider === 'openai' || state.sttProvider === 'platform') ? 'marin' : 'aura-2-thalia-en') }),
  useVoiceInput: () => ({ state: 'idle', isRecording: false, isConnecting: false, isFinalizing: false, error: null, clearError: vi.fn(), isSupported: false, analyserRef: { current: null }, startRecording: vi.fn(), stopRecording: vi.fn() }),
}))
const readAloudRestart = vi.fn()
const resetConnection = vi.fn()
vi.mock('@renderer/lib/voice/services/read-aloud', () => ({
  readAloud: { restart: () => readAloudRestart(), resetConnection: () => resetConnection() },
}))
vi.mock('@renderer/hooks/use-read-aloud', () => ({
  useReadAloud: () => ({ status: 'idle', isActive: false, toggle: vi.fn(), error: null }),
}))
vi.mock('@renderer/hooks/use-user-music', () => ({
  userMusicSupported: () => state.userMusicSupported,
}))
vi.mock('@renderer/hooks/use-platform-auth', () => ({
  usePlatformAuthStatus: () => ({ data: { connected: state.platformConnected } }),
}))
vi.mock('@renderer/components/ui/voice-input-button', () => ({
  VoiceInputButton: () => null,
  VoiceInputError: () => null,
}))

describe('VoiceTab', () => {
  beforeEach(() => {
    state.routing = undefined
    state.isAuthMode = false
    state.isAdmin = true
    state.ttsConfigured = true
    state.sttProvider = 'deepgram'
    state.defaultVoice = undefined
    state.userVoice = undefined
    state.platformConnected = false
    state.openaiConfigured = true
    updateSettings.mockReset()
    updateUserSettings.mockReset()
    useSettingsCalls.length = 0
  })

  it.each(['Speech-to-text', 'Text-to-speech', 'Voice mode'])('shows missing connections and disables unavailable %s options', (label) => {
    state.routing = { stt: null, tts: null, conversation: null }
    state.openaiConfigured = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('OpenAI API Key')).toBeEnabled()
    expect(screen.getByLabelText('Deepgram API Key')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Account settings' })).toBeEnabled()
    fireEvent.click(screen.getByLabelText(label))
    const openai = screen.getByRole('option', { name: /OpenAI.*Requires API key/ })
    expect(openai).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: /Platform.*Sign in required/ })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: 'Off' })).not.toHaveAttribute('aria-disabled', 'true')
    if (label === 'Voice mode') {
      expect(screen.getByRole('option', { name: /Chained.*Choose both/ })).toHaveAttribute('aria-disabled', 'true')
    }
    fireEvent.click(openai)
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('preserves a selected provider after its key is removed and disables dependent calls', () => {
    state.routing = { stt: 'openai', tts: 'deepgram', conversation: 'chained' }
    state.openaiConfigured = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Speech-to-text')).toHaveTextContent('OpenAI')
    expect(screen.getByText('Requires API key')).toBeVisible()
    expect(screen.queryByText('Test')).toBeNull()
    fireEvent.click(screen.getByLabelText('Voice mode'))
    expect(screen.getByRole('option', { name: /Chained.*Connect both/ })).toHaveAttribute('aria-disabled', 'true')
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('edits one route at a time, shares keys and only offers native Live providers or chained', () => {
    state.routing = { stt: 'deepgram', tts: 'openai', conversation: 'openai' }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Speech-to-text')).toHaveTextContent('Deepgram')
    expect(screen.getByLabelText('Text-to-speech')).toHaveTextContent('OpenAI')
    expect(screen.getByLabelText('OpenAI API Key')).toBeInTheDocument()
    expect(screen.getByLabelText('Deepgram API Key')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Voice mode'))
    expect(screen.queryByRole('option', { name: /Deepgram/ })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /Chained/ }))
    expect(updateSettings).toHaveBeenCalledWith({ voice: { routing: { conversation: 'chained' } } })
  })

  it('still sends the single selection to older hosts', () => {
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Provider'))
    fireEvent.click(screen.getByRole('option', { name: /OpenAI/ }))
    expect(updateSettings).toHaveBeenCalledWith({ voice: { sttProvider: 'openai' } }, expect.anything())
  })

  it('drops cached speech credentials when the TTS connection changes', () => {
    state.routing = { stt: 'deepgram', tts: 'openai', conversation: 'chained' }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByText(/Chained calls on iOS require Deepgram/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Text-to-speech'))
    fireEvent.click(screen.getByRole('option', { name: /Deepgram/ }))
    expect(updateSettings).toHaveBeenCalledWith({ voice: { routing: { tts: 'deepgram' } } }, expect.anything())
    updateSettings.mock.calls[0][1].onSuccess()
    expect(resetConnection).toHaveBeenCalledOnce()
  })

  it('a member of a shared deployment sees only their own voice and speed', () => {
    state.isAuthMode = true
    state.isAdmin = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByTestId('personal-voice-section')).toBeInTheDocument()
    expect(screen.getByText('Your voice')).toBeInTheDocument()
    expect(screen.getByLabelText('Speed')).toBeInTheDocument()
    expect(screen.queryByLabelText('Provider')).toBeNull()
    expect(screen.queryByText('Connections')).toBeNull()
    expect(screen.queryByTestId('default-voice-section')).toBeNull()
    expect(screen.queryByText('Test')).toBeNull()
    // The settings endpoint is admin-only: a member's tab must never request it.
    expect(useSettingsCalls.length).toBeGreaterThan(0)
    expect(useSettingsCalls.every((o) => o?.enabled === false)).toBe(true)
  })

  it('tells a member to ask an admin when speech is not set up', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.ttsConfigured = false
    renderWithProviders(<VoiceTab />)
    expect(screen.getByTestId('voice-unavailable-note')).toBeInTheDocument()
    expect(screen.queryByTestId('personal-voice-section')).toBeNull()
  })

  it('an admin of a shared deployment also gets the provider, key, and default voice', () => {
    state.isAuthMode = true
    state.isAdmin = true
    renderWithProviders(<VoiceTab />)
    expect(screen.getByTestId('personal-voice-section')).toBeInTheDocument()
    expect(screen.getByLabelText('Provider')).toBeInTheDocument()
    expect(screen.getByTestId('default-voice-section')).toBeInTheDocument()
  })

  it('a local install has one person, so there is no separate default voice', () => {
    renderWithProviders(<VoiceTab />)
    expect(screen.getByText('Playback')).toBeInTheDocument()
    expect(screen.getByLabelText('Provider')).toBeInTheDocument()
    expect(screen.queryByTestId('default-voice-section')).toBeNull()
  })

  it('shows the workspace default until the user picks, then their own pick and pace', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.defaultVoice = 'aura-2-zeus-en'
    const first = renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Workspace Default (Zeus)')
    expect(screen.getByLabelText('Speed')).toHaveTextContent('Normal')
    first.unmount()

    state.userVoice = { ttsVoice: 'aura-2-luna-en', ttsSpeed: 1.2 }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Luna')
    expect(screen.getByLabelText('Speed')).toHaveTextContent('1.2×')
  })

  it('picking the workspace default again unsets the personal voice', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.defaultVoice = 'aura-2-zeus-en'
    state.userVoice = { ttsVoice: 'aura-2-luna-en' }
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    fireEvent.click(screen.getByRole('option', { name: /Workspace Default \(Zeus\)/ }))
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { ttsVoice: null } }, expect.anything())
  })

  it('describes Platform as OpenAI voice through the platform connection', () => {
    state.sttProvider = 'platform'
    state.platformConnected = true
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Provider'))
    expect(screen.getByRole('option', { name: /Platform/ })).toHaveTextContent('GPT-4o Mini Transcribe')
    expect(screen.getByRole('option', { name: /Platform/ })).toHaveTextContent('GPT-Live')
    expect(screen.getByText(/Uses OpenAI voice via your platform connection/)).toBeInTheDocument()
    expect(screen.getByText(/No API key required/)).toBeInTheDocument()
    expect(screen.getByLabelText('OpenAI API Key')).toBeInTheDocument()
    expect(screen.getByLabelText('Deepgram API Key')).toBeInTheDocument()
  })

  it('offers OpenAI read-aloud voices while explaining the separate Live voice', () => {
    state.sttProvider = 'openai'
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Marin')
    expect(screen.getByLabelText('Speed')).toHaveTextContent('Normal')
    expect(screen.getByText(/Conversation voice uses OpenAI Live with the Marin voice/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    fireEvent.click(screen.getByRole('option', { name: /Cedar/ }))
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { ttsVoice: 'cedar' } }, expect.anything())
  })

  it('a local install offers no workspace default: there is nobody else to follow', () => {
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Thalia')
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    expect(screen.queryByRole('option', { name: /Workspace Default/ })).toBeNull()
  })

  it('the hold sound is on until turned off, and the choice is the person\'s own', () => {
    renderWithProviders(<VoiceTab />)
    const toggle = screen.getByLabelText('Hold sound in voice mode')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { holdSound: false } })
  })

  it('a muted hold sound shows as off', () => {
    state.userVoice = { holdSound: false }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Hold sound in voice mode')).toHaveAttribute('aria-checked', 'false')
  })

  it('offers the person\'s own music as the hold sound where the window can reach a player', () => {
    renderWithProviders(<VoiceTab />)
    const toggle = screen.getByLabelText('Use my music as the hold sound')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { userMusic: false } })
  })

  it('the music choice stands on its own: a muted hold sound still lets voice mode pause the player', () => {
    state.userVoice = { holdSound: false, userMusic: false }
    renderWithProviders(<VoiceTab />)
    const toggle = screen.getByLabelText('Use my music as the hold sound')
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle).toBeEnabled()
  })

  it('does not mention music where there is no player to reach', () => {
    state.userMusicSupported = false
    renderWithProviders(<VoiceTab />)
    expect(screen.queryByLabelText('Use my music as the hold sound')).toBeNull()
    state.userMusicSupported = true
  })

  it('a saved speed reaches the reader, which drops its cached credentials', () => {
    state.userVoice = { ttsSpeed: 1.2 }
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Speed'))
    fireEvent.click(screen.getByRole('option', { name: 'Normal' }))
    expect(updateUserSettings).toHaveBeenLastCalledWith({ voice: { ttsSpeed: 1 } }, expect.objectContaining({ onSuccess: expect.any(Function) }))
    expect(readAloudRestart).not.toHaveBeenCalled()
    updateUserSettings.mock.calls.at(-1)?.[1].onSuccess()
    expect(readAloudRestart).toHaveBeenCalledTimes(1)
  })

  it('a speed off the preset list still renders readably', () => {
    state.userVoice = { ttsSpeed: 1.05 }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Speed')).toHaveTextContent('1.05×')
  })

  it('a stored pick the provider no longer offers reads as no pick', () => {
    state.isAuthMode = true
    state.isAdmin = false
    state.defaultVoice = 'aura-2-zeus-en'
    state.userVoice = { ttsVoice: 'aura-retired-en' }
    renderWithProviders(<VoiceTab />)
    expect(screen.getByLabelText('Voice', { selector: '#tts-voice' })).toHaveTextContent('Workspace Default (Zeus)')
  })

  it('writes the personal pick to user settings, not the deployment settings', () => {
    renderWithProviders(<VoiceTab />)
    fireEvent.click(screen.getByLabelText('Voice', { selector: '#tts-voice' }))
    fireEvent.click(screen.getByRole('option', { name: /Luna/ }))
    expect(updateUserSettings).toHaveBeenCalledWith({ voice: { ttsVoice: 'aura-2-luna-en' } }, expect.anything())
    expect(updateSettings).not.toHaveBeenCalled()
  })
})
