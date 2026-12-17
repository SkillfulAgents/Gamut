import { parseAttachedFiles, parseMountedFolders } from './attached-files'
import { parseComputerUseNote } from './computer-use-note'
import { parseDashboardCommentContext } from './dashboard-comment'
import { parseDictationNote } from './dictation-note'
import type { Mention } from './mentions'
import type { References } from '../user-message/chip-kind'
import { chipFormats } from '../user-message/registry'
import { parseSenderPrefix } from './sender-prefix'

export interface UserMessageParts {
  /** Sender lifted from an escaped "\[sender]: " attribution prefix. */
  sender: string | null
  /** The people and agents the message @-mentions, drawn as chips where their names stand. */
  mentions: Mention[]
  /** The message only notified the teammates it tags; the agent did not run. */
  silent: boolean
  attachedFiles: string[]
  mountedFolders: { containerPath: string; hostPath: string }[]
  /** What a dashboard comment told the agent beside the comment itself, folded in the bubble. */
  dashboardContext: string | null
  /** The message text with every structured block above removed. */
  text: string
}

// Draft recovery needs the original attachment blocks, including older spellings.
// A later send in a merged bubble keeps its sender attribution inline.
export function parseUserSend(rawText: string, liftSender: boolean) {
  const { sender, cleanText: body } = liftSender ? parseSenderPrefix(rawText) : { sender: null, cleanText: rawText }
  const prefix = rawText.slice(0, rawText.length - body.length)
  const { cleanText: afterComputerUse } = parseComputerUseNote(body)
  const { cleanText: afterNote } = parseDictationNote(afterComputerUse)
  const refs: References = { tokens: new Map(), mentions: [], silent: false }
  const authored = chipFormats.reduce((text, format) => format.read(text, refs), afterNote)
  const { tokens, mentions, silent } = refs
  const { cleanText: afterFiles, attachedFiles } = parseAttachedFiles(authored)
  const { cleanText: afterFolders, mountedFolders } = parseMountedFolders(afterFiles)
  const { cleanText: text, context: dashboardContext } = parseDashboardCommentContext(afterFolders)
  const parts: UserMessageParts = { sender, mentions, silent, attachedFiles, mountedFolders, dashboardContext, text }
  return { parts, tokens, editable: prefix + authored, title: prefix + (text === afterFolders ? authored : text) }
}

export function parseUserMessageParts(rawText: string): UserMessageParts {
  return parseUserSend(rawText, true).parts
}
