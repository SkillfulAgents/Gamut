/**
 * What a person asked for in a user transcript entry: its text as the
 * transcript bubble shows it, or null for an entry no person wrote (a tool
 * result, a task notification, a compaction summary, a system notice, a
 * command's output). Shared by the session-complete summary and the actor's
 * transcript query (`{ kind: 'user-request' }`).
 */
import type { JsonlMessageEntry, JsonlSystemEntry } from '@shared/lib/types/agent'
import { isTaskNotificationMessage, isToolResultOnlyMessage, messageTextContent, parseCommandMessage } from './message-transform'
import { appendAttachedFiles } from './attached-files'
import { isSystemMessageText } from './system-message'
import { parseUserSends, readableUserSends } from './user-message-parts'

export function userRequestText(
  entry: JsonlMessageEntry | JsonlSystemEntry,
  options?: { includeAttachedFiles?: boolean },
): string | null {
  if (
    entry.type !== 'user' ||
    entry.isCompactSummary ||
    isToolResultOnlyMessage(entry) ||
    isTaskNotificationMessage(entry)
  ) {
    return null
  }

  const content = messageTextContent(entry)
  const { text } = content
  if (!text.trim() || isSystemMessageText(text)) {
    return null
  }

  const command = content.sendOffsets ? null : parseCommandMessage(text)
  if (command?.type === 'command-output') return null
  if (command?.type === 'slash-command') {
    content.text = command.args ? `/${command.name} ${command.args}` : `/${command.name}`
  }

  const sends = parseUserSends(content)
  const readable = readableUserSends(sends).trim()
  if (options?.includeAttachedFiles) return appendAttachedFiles(readable, sends.flatMap(send => send.attachedFiles)) || null
  return readable || null
}
