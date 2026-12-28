import type { JsonlMessageEntry } from '../types/agent'
import type { ApiMessageContent } from '../types/api'
import { messageTextContent, parseCommandMessage, splitSends } from '../utils/message-content'
import { isTaskNotificationMessage, isToolResultOnlyMessage } from '../utils/message-transform'
import { isInterruptMarkerText, isNoticeText } from './authorship'

/** Why a user-role transcript entry is not something a person sent. */
export type InjectedEntryKind =
  | 'tool_result' | 'task_notification' | 'compact_summary' | 'injected' | 'system' | 'interrupt' | 'command_output'

/**
 * Who wrote a user-role entry, for every reader that must tell. A turn the
 * runtime merged from several sends is injected only when all of them are.
 */
export function injectedEntryKind(entry: JsonlMessageEntry, content: ApiMessageContent = messageTextContent(entry)): InjectedEntryKind | null {
  if (isToolResultOnlyMessage(entry)) return 'tool_result'
  if (isTaskNotificationMessage(entry)) return 'task_notification'
  if (entry.isCompactSummary) return 'compact_summary'
  if ('isMeta' in entry && entry.isMeta) return 'injected'
  const sends = splitSends(content)
  if (sends.every(isNoticeText)) return sends.every(isInterruptMarkerText) ? 'interrupt' : 'system'
  if (parseCommandMessage(content)?.type === 'command-output') return 'command_output'
  return null
}
