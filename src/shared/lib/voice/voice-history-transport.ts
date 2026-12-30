import type { ApiMessageOrBoundary } from '../types/api'
import { UserMessage } from '../user-message'
import { plainUserTags } from '../utils/mentions'
import { splitSends } from '../utils/message-content'
import { VOICE_HISTORY_MAX_BYTES, VOICE_HISTORY_MAX_MESSAGE_CHARS, VOICE_HISTORY_MAX_MESSAGES, type VoiceHistory } from './conversation-types'
import { readVoiceExitTranscript } from './voice-exit-transcript'
import { VOICE_MODE_EXITED_MARKER } from './voice-mode-messages'

const utf8 = new TextEncoder()

/** Newest-first fill under the transport caps, returned oldest-first; the host trims to the model's token budget. */
export function boundVoiceHistoryTransport(history: VoiceHistory): VoiceHistory {
  const kept: VoiceHistory = []
  let bytes = '[]'.length
  for (let i = history.length - 1; i >= 0 && kept.length < VOICE_HISTORY_MAX_MESSAGES; i--) {
    const entry = { role: history[i].role, content: history[i].content.slice(0, VOICE_HISTORY_MAX_MESSAGE_CHARS) }
    const cost = utf8.encode(JSON.stringify(entry)).byteLength + ','.length
    if (bytes + cost > VOICE_HISTORY_MAX_BYTES) break
    bytes += cost
    kept.push(entry)
  }
  return kept.reverse()
}

/** A session's transcript as the voice model starts from it: what was said, without the blocks and ids written for the agent. */
export function voiceHistoryOf(messages: readonly ApiMessageOrBoundary[], pendingExit?: string): VoiceHistory {
  const history = messages.flatMap((message): VoiceHistory => {
    if (message.type !== 'user' && message.type !== 'assistant') return []
    // The SDK can merge a transcript-only append with the next typed send.
    // Restore speech at its original position without treating the whole
    // user-role notice (including the assistant's words) as a user request.
    if (message.type === 'user' && message.content.text.includes(VOICE_MODE_EXITED_MARKER)) {
      return splitSends(message.content).flatMap((send): VoiceHistory => {
        if (send.startsWith(VOICE_MODE_EXITED_MARKER)) return readVoiceExitTranscript(send)
        const content = UserMessage.fromAgentText(send).requestText
        return content.trim() ? [{ role: 'user', content }] : []
      })
    }
    const content = message.type === 'user'
      ? UserMessage.fromContent(message.content).requestText
      : plainUserTags(message.content.text)
    return content.trim() ? [{ role: message.type, content }] : []
  })
  if (pendingExit) history.push(...readVoiceExitTranscript(pendingExit))
  return boundVoiceHistoryTransport(history)
}
