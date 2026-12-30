import { describe, expect, it } from 'vitest'
import { VOICE_HISTORY_MAX_BYTES, VOICE_HISTORY_MAX_MESSAGE_CHARS, VOICE_HISTORY_MAX_MESSAGES, VOICE_LIVE_BODY_MAX_BYTES, voiceHistorySchema, type VoiceHistory } from './conversation-types'
import { liveMappingSchema } from './live-types'
import type { ApiMessageOrBoundary } from '../types/api'
import { UserMessage } from '../user-message'
import { boundVoiceHistoryTransport, voiceHistoryOf } from './voice-history-transport'
import { VoiceExitTranscript } from './voice-exit-transcript'
import { VOICE_MODE_ENTERED_MESSAGE, VOICE_MODE_EXITED_MESSAGE } from './voice-mode-messages'

const role = (i: number): VoiceHistory[number]['role'] => (i % 2 ? 'assistant' : 'user')
const chat = (count: number, text: string): VoiceHistory => Array.from({ length: count }, (_, i) => ({ role: role(i), content: `${i} ${text}` }))
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
// Realistic worst cases for the other fields sharing the body: a max-length SDP
// offer with CRLF line endings, and max-length CJK mapping fields.
const sdp = 'a=candidate:0123456789 1 udp 2122260223 192.168.1.10 51234 typ host\r\n'.repeat(1000).slice(0, 64000)
const mapping = { kind: 'request' as const, transcript: '界'.repeat(16000), previousRequest: '界'.repeat(4000), agentBusy: true }

describe('boundVoiceHistoryTransport', () => {
  it('returns short histories intact and oldest-first', () => {
    const history = chat(3, 'hello')
    expect(boundVoiceHistoryTransport(history)).toEqual(history)
  })

  it('keeps the newest turns when 80 long turns would exceed the body limit', () => {
    const history = chat(80, 'x'.repeat(2000))
    expect(bytes({ sdp, history })).toBeGreaterThan(VOICE_LIVE_BODY_MAX_BYTES)
    const out = boundVoiceHistoryTransport(history)
    expect(out.length).toBeGreaterThan(0)
    expect(out.length).toBeLessThan(history.length)
    expect(out.at(-1)).toEqual(history.at(-1))
    expect(bytes(out)).toBeLessThanOrEqual(VOICE_HISTORY_MAX_BYTES)
  })

  it.each([
    ['ascii', 'x'.repeat(VOICE_HISTORY_MAX_MESSAGE_CHARS)],
    ['cjk', '界'.repeat(VOICE_HISTORY_MAX_MESSAGE_CHARS)],
    ['emoji', '🌍'.repeat(VOICE_HISTORY_MAX_MESSAGE_CHARS / 2)],
    ['escaped', '"\\\n\t'.repeat(VOICE_HISTORY_MAX_MESSAGE_CHARS / 4)],
  ])('fits the session and mapping bodies under the host limit with %s history', (_, text) => {
    const out = boundVoiceHistoryTransport(chat(VOICE_HISTORY_MAX_MESSAGES + 10, text))
    expect(voiceHistorySchema.safeParse(out).success).toBe(true)
    expect(bytes(out)).toBeLessThanOrEqual(VOICE_HISTORY_MAX_BYTES)
    expect(bytes({ sdp, history: out })).toBeLessThanOrEqual(VOICE_LIVE_BODY_MAX_BYTES)
    const request = { ...mapping, history: out }
    expect(liveMappingSchema.safeParse(request).success).toBe(true)
    expect(bytes(request)).toBeLessThanOrEqual(VOICE_LIVE_BODY_MAX_BYTES)
  })

  it('never exceeds the message cap', () => {
    const out = boundVoiceHistoryTransport(chat(200, 'ok'))
    expect(out).toHaveLength(VOICE_HISTORY_MAX_MESSAGES)
    expect(out.at(-1)?.content).toBe('199 ok')
  })

  it('clips each turn to the schema character limit before measuring it', () => {
    const out = boundVoiceHistoryTransport([{ role: 'user', content: 'A'.repeat(3_000_000) }])
    expect(out).toHaveLength(1)
    expect(out[0].content).toHaveLength(VOICE_HISTORY_MAX_MESSAGE_CHARS)
  })
})

describe('voiceHistoryOf', () => {
  const message = (type: 'user' | 'assistant', text: string, sendOffsets?: number[]) =>
    ({ id: text, type, content: { text, sendOffsets }, toolCalls: [], createdAt: new Date(0) }) as ApiMessageOrBoundary

  it('omits runtime notices and stop markers while keeping requests queued alongside them', () => {
    const notice = '[SYSTEM] The user switched to voice mode.\n'
    expect(voiceHistoryOf([
      message('user', notice),
      message('user', '[Request interrupted by user for tool use]'),
      message('user', notice + 'Continue please', [notice.length]),
      message('assistant', 'Sure'),
      message('user', '[SYSTEM] The user left voice mode.'),
    ])).toEqual([
      { role: 'user', content: 'Continue please' },
      { role: 'assistant', content: 'Sure' },
    ])
  })

  it('restores just the dialogue from an exit between other sends merged into one SDK turn', () => {
    const speech = new VoiceExitTranscript('/workspace/sessions/s1/transcript-0.md')
    speech.append({ role: 'user', text: 'Remind me of the choices.' })
    speech.append({ role: 'assistant', text: 'A train or a boat.' })
    const sends = ['Earlier text', VOICE_MODE_ENTERED_MESSAGE, speech.notice(), 'Do the second one.']
    const offsets = sends.slice(1).map((_, i) => sends.slice(0, i + 1).join('\n').length + 1)
    expect(voiceHistoryOf([
      message('user', sends.join('\n'), offsets),
      message('assistant', 'Which date?'),
      message('user', VOICE_MODE_EXITED_MESSAGE),
    ])).toEqual([
      { role: 'user', content: 'Earlier text' },
      { role: 'user', content: 'Remind me of the choices.' },
      { role: 'assistant', content: 'A train or a boat.' },
      { role: 'user', content: 'Do the second one.' },
      { role: 'assistant', content: 'Which date?' },
    ])
  })

  it('bounds the expanded speech and prioritizes the latest call even before its exit is persisted', () => {
    const first = new VoiceExitTranscript('/workspace/sessions/s1/transcript-0.md')
    for (let i = 0; i < 180; i++) first.append({ role: role(i), text: `Turn ${i}` })
    const last = new VoiceExitTranscript('/workspace/sessions/s1/transcript-1.md')
    last.append({ role: 'user', text: 'One more question.' })
    const history = voiceHistoryOf([message('user', first.notice())], last.notice())
    expect(history).toHaveLength(VOICE_HISTORY_MAX_MESSAGES)
    expect(history.slice(-2)).toEqual([
      { role: role(179), content: 'Turn 179' },
      { role: 'user', content: 'One more question.' },
    ])
    expect(voiceHistorySchema.safeParse(history).success).toBe(true)
    expect(bytes(history)).toBeLessThanOrEqual(VOICE_HISTORY_MAX_BYTES)
  })

  it('gives the voice model what was said, without ids, emails or notes for the agent', () => {
    const sent = UserMessage.fromDraft('Ask [[user:mike-id|Mike]] about this', { dictated: true, attachedFiles: ['/workspace/uploads/plan.md'] })
      .toAgentText({ members: new Map([['mike-id', { id: 'mike-id', name: 'Mike', email: 'mike@acme.com' }]]) })
    expect(voiceHistoryOf([
      message('user', '\\[Dana]: ' + sent),
      { id: 'b', type: 'compact_boundary' } as ApiMessageOrBoundary,
      message('assistant', ' '),
      message('assistant', 'Told [@Mike](user:mike-id)'),
    ])).toEqual([
      { role: 'user', content: '\\[Dana]: Ask @Mike about this\n\n[Attached files:]\n- /workspace/uploads/plan.md' },
      { role: 'assistant', content: 'Told @Mike' },
    ])
  })
})
