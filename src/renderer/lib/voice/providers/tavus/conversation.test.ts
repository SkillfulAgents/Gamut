import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TavusConversationAdapter } from './conversation'

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), mic: { enabled: true, stop: vi.fn() },
  audio: { play: vi.fn(async () => {}), pause: vi.fn(), muted: false },
  join: vi.fn(), destroy: vi.fn(async () => {}), send: vi.fn(), release: vi.fn(),
  handlers: new Map<string, (event?: unknown) => void>(),
}))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.fetch }))
vi.mock('../../services/read-aloud', () => ({ readAloud: { suspend: () => mocks.release } }))
vi.mock('../../shared/audio-capture', () => ({ acquireMicStream: async () => ({ getAudioTracks: () => [mocks.mic] }) }))
vi.mock('@daily-co/daily-js', () => ({
  default: { createCallObject: () => ({
    join: mocks.join, destroy: mocks.destroy, sendAppMessage: mocks.send,
    participants: () => ({ pal: { local: false }, local: { local: true } }),
    on: (event: string, fn: () => void) => mocks.handlers.set(event, fn),
  }) },
}))
const room = () => Response.json({ handle: 'handle', session: { id: 'c1' }, transport: { type: 'daily', toolName: 'test' } })
function receive(event: string, properties: object, fromId = 'pal', id = 'c1', turn?: number) {
  mocks.handlers.get('app-message')!({ fromId, data: {
    message_type: 'conversation', conversation_id: id, turn_idx: turn, event_type: 'conversation.' + event, properties,
  } })
}
const request = { name: 'test', tool_call_id: '1', arguments: '{"request":"look up my notes"}' }
const speak = () => receive('utterance', { role: 'user', speech: 'look up my notes' })
const command = vi.fn(async () => ({ accepted: true as const }))
const speech = vi.fn()
let adapter: TavusConversationAdapter

describe('Tavus conversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    mocks.fetch.mockImplementation(async () => room())
    mocks.join.mockImplementation(async () => {
      mocks.handlers.get('track-started')!({ type: 'audio', track: {}, participant: { local: false } })
    })
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('MediaStream', class {})
    vi.stubGlobal('Audio', class { constructor() { return mocks.audio } })
    adapter = new TavusConversationAdapter({ agentSlug: 'ada', sessionId: 's1', history: [] }, {
      onSnapshot: vi.fn(), onError: vi.fn(), onCommand: command, onSpeech: speech,
    })
  })
  afterEach(() => { adapter.close(); vi.unstubAllGlobals() })

  it('only accepts a matching remote tool after user speech and waits for the final reply', async () => {
    await adapter.start()
    receive('tool_call', { ...request, tool_call_id: 'unsolicited' })
    expect(command).not.toHaveBeenCalled()
    mocks.send.mockClear()
    speak()
    receive('tool_call', request, 'local')
    receive('tool_call', request, 'pal', 'other-room')
    receive('tool_call', { ...request, name: 'other-tool' })
    expect(command).not.toHaveBeenCalled()
    receive('tool_call', request)
    receive('tool_call', request)
    expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'submit', text: 'look up my notes' })
    adapter.acceptAgentEvent({ type: 'reset' })
    adapter.acceptAgentEvent({ type: 'reply', segment: 1, complete: false, text: 'partial' })
    adapter.acceptAgentEvent({ type: 'state', state: { active: false, background: true, awaiting: false, toolsUsed: true } })
    expect(mocks.send).not.toHaveBeenCalled()
    adapter.setPaused(true)
    adapter.acceptAgentEvent({ type: 'reply', segment: 2, complete: true, text: 'final' })
    adapter.acceptAgentEvent({ type: 'turn-ended', turnId: 't1', outcome: 'completed' })
    expect(mocks.send).not.toHaveBeenCalled()
    adapter.setPaused(false)
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
      message_type: 'conversation', event_type: 'conversation.tool_result', conversation_id: 'c1',
      properties: { tool_call_id: '1', output: 'final', status: 'success' },
    }, '*')
  })

  it('does not run a tool on microphone activity or twice for the same utterance', async () => {
    await adapter.start()
    receive('started_speaking', { role: 'user' })
    receive('utterance', { role: 'user', speech: '  ' })
    receive('tool_call', { ...request, tool_call_id: 'early' })
    expect(command).not.toHaveBeenCalled()
    receive('utterance', { role: 'user', speech: 'look up my notes' }, 'pal', 'c1', 2)
    receive('tool_call', { ...request, tool_call_id: 'stale' }, 'pal', 'c1', 1)
    expect(command).not.toHaveBeenCalled()
    receive('tool_call', request, 'pal', 'c1', 2)
    receive('tool_call', { ...request, tool_call_id: 'second' }, 'pal', 'c1', 2)
    expect(command).toHaveBeenCalledTimes(1)
  })

  it('retains a cancellation when the coordinator publishes idle before the adapter resumes', async () => {
    await adapter.start()
    speak()
    receive('tool_call', request)
    adapter.setPaused(true)
    adapter.acceptAgentEvent({ type: 'reply', segment: 1, complete: true, text: 'partial' })
    adapter.acceptAgentEvent({ type: 'turn-ended', turnId: 't1', outcome: 'cancelled' })
    adapter.acceptAgentEvent({ type: 'state', state: { active: false, awaiting: false, toolsUsed: false } })
    adapter.setPaused(false)
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      properties: { tool_call_id: '1', output: 'Request cancelled.', status: 'error' },
    }), '*')
  })

  it('keeps a long Unicode reply within the app message byte limit', async () => {
    await adapter.start()
    speak()
    receive('tool_call', { ...request, tool_call_id: 'é'.repeat(199) })
    adapter.acceptAgentEvent({ type: 'reply', segment: 1, complete: true, text: '🔊'.repeat(2000) })
    adapter.acceptAgentEvent({ type: 'turn-ended', turnId: 't1', outcome: 'completed' })
    const [message] = mocks.send.mock.calls[0]
    expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThan(4096)
    expect(message.properties.output).toContain('[full reply in chat]')
  })

  it('ends the room once on page exit even without a React unmount', async () => {
    await adapter.start()
    window.dispatchEvent(new Event('pagehide'))
    expect(mocks.fetch).toHaveBeenLastCalledWith('/api/voice/live/session/handle', { method: 'DELETE', keepalive: true })
    adapter.close()
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.mic.stop).toHaveBeenCalledTimes(1)
    expect(mocks.destroy).toHaveBeenCalledTimes(1)
    expect(mocks.release).toHaveBeenCalledTimes(1)
  })

  it('keeps mute independent from pause, avoids duplicate speech and handles interruption', async () => {
    adapter.setMicrophoneMuted(true)
    await adapter.start()
    adapter.setPaused(true)
    adapter.setPaused(false)
    expect(mocks.mic.enabled).toBe(false)
    adapter.setMicrophoneMuted(false)
    expect(mocks.mic.enabled).toBe(true)
    receive('utterance', { role: 'pal', speech: 'Hello' })
    receive('utterance', { role: 'replica', speech: 'Hello' })
    adapter.setOutputMuted(true)
    expect(mocks.audio.muted).toBe(true)
    receive('utterance', { role: 'pal', speech: 'Muted' })
    expect(speech).toHaveBeenCalledExactlyOnceWith({ role: 'assistant', text: 'Hello' })
    speak()
    receive('tool_call', request)
    adapter.acceptAgentEvent({ type: 'state', state: { active: true, awaiting: false, toolsUsed: false } })
    adapter.pressMic()
    expect(command).toHaveBeenLastCalledWith({ type: 'cancel' })
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'conversation.interrupt' }), '*')
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
      properties: expect.objectContaining({ status: 'error', tool_call_id: '1' }),
    }), '*')
  })

  it('releases a room created after close without joining it', async () => {
    const response = Promise.withResolvers<Response>()
    mocks.fetch.mockReturnValueOnce(response.promise)
    const starting = adapter.start()
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1))
    adapter.close()
    response.resolve(room())
    await starting
    expect(mocks.join).not.toHaveBeenCalled()
    expect(mocks.fetch).toHaveBeenLastCalledWith('/api/voice/live/session/handle', { method: 'DELETE', keepalive: true })
    expect(mocks.mic.stop).toHaveBeenCalledTimes(1)
    expect(mocks.destroy).toHaveBeenCalledTimes(1)
    expect(mocks.release).toHaveBeenCalledTimes(1)
  })

  it('cleans up a failed join and hides SDK errors', async () => {
    mocks.join.mockRejectedValueOnce(new Error('token'))
    await expect(adapter.start()).rejects.toThrow('Could not join the Tavus room.')
    adapter.close()
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.destroy).toHaveBeenCalledTimes(1)
    expect(mocks.mic.stop).toHaveBeenCalledTimes(1)
  })
})
