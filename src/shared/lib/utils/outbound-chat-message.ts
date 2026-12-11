import type { JsonlMessageEntry } from '@shared/lib/types/agent'
import { SYSTEM_MESSAGE_PREFIX } from './system-message'

const notice = `${SYSTEM_MESSAGE_PREFIX}A message was sent to the user on your behalf via chat integration`
const header = `${notice}.\n`
const legacyHeader = `${notice}:\n`

/** Keep context on one header line so any text, including a blank line, can be sent verbatim. */
export function buildOutboundChatNotice(message: string, context?: string): string {
  return `${header}${context ? `Internal context: ${JSON.stringify(context)}\n` : ''}\n${message}`
}

/** The SDK logs a transcript-only user entry. The host fallback writes an assistant entry without an SDK role or id. */
export function outboundChatBody(entry: JsonlMessageEntry): string | null {
  if (!entry.message) return null
  const isReceipt = entry.type === 'user'
    ? entry.queueTranscriptOnly === true
    : entry.message.role === undefined && entry.message.id === undefined
  if (!isReceipt) return null
  const content = entry.message.content
  if (typeof content !== 'string' && !Array.isArray(content)) return null
  const text = typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text).join('')

  if (text.startsWith(header)) {
    const end = text.indexOf('\n\n')
    return end < 0 ? '' : text.slice(end + 2)
  }
  if (!text.startsWith(legacyHeader)) return null
  const body = text.slice(legacyHeader.length)
  if (!body.startsWith('[Internal context: ')) return body
  // Older writers did not escape the context. If the delimiter occurs more
  // than once, only the suffix after the last one is certainly public.
  const end = body.lastIndexOf(']\n\n')
  return end < 0 ? '' : body.slice(end + 3)
}
