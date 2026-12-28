/**
 * What a person asked for in a user transcript entry: its text as the
 * transcript bubble shows it, or null for an entry no person wrote (a tool
 * result, a task notification, a compaction summary, a system notice, the
 * stop marker, a command's output). Shared by the session-complete summary and
 * the actor's transcript query (`{ kind: 'user-request' }`).
 */
import type { JsonlMessageEntry, JsonlSystemEntry } from '@shared/lib/types/agent'
import { UserMessage } from '../user-message'
import { injectedEntryKind } from '../user-message/entry'
import { messageTextContent, parseCommandMessage } from './message-content'

export function userRequestText(
  entry: JsonlMessageEntry | JsonlSystemEntry,
): string | null {
  if (entry.type !== 'user') return null
  const content = messageTextContent(entry)
  if (injectedEntryKind(entry, content)) return null
  const command = parseCommandMessage(content)
  return UserMessage.fromContent(command ? { text: command.text } : content).presentationString.trim() || null
}
