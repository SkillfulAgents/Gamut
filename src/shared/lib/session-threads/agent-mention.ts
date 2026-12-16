import { mentionName } from '../utils/mentions'
import { parseUserMessageParts } from '../utils/user-message-parts'

// The caller also checks the explicit invocation flag. Never treat pasted
// history, code samples or a name in attachment metadata as a new request.
export function isThreadAgentMention(text: string, name: string): boolean {
  const agent = mentionName(name)
  if (!agent) return false
  const { text: body } = parseUserMessageParts(text, { liftSender: false })
  const prose = body
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)|``[^`]*``|`[^`\n]*`/g, ' ')
    .replace(/^[ \t]*>.*$|“[^”\n]*”|"[^"\n]*"/gm, ' ')
  const escaped = agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('(?:^|[\\s(])@' + escaped + '(?=$|[\\s,!?;:)]|\\.(?:\\s|$))', 'iu').test(prose)
}
