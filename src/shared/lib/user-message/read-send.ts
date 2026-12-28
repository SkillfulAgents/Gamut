import { parseAttachedFiles, parseMountedFolders } from '../utils/attached-files'
import { parseComputerUseNote } from '../utils/computer-use-note'
import { parseDashboardCommentContext } from '../utils/dashboard-comment'
import { parseDictationNote } from '../utils/dictation-note'
import type { Mention } from '../utils/mentions'
import { parseSenderPrefix } from '../utils/sender-prefix'
import { isNoticeText } from './authorship'
import type { References } from './chip-kind'
import { InlineParts } from './inline-parts'
import { chipFormats } from './registry'

/** One send, with every block the app added to it lifted out of the text. */
export interface UserSend {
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
  /** The app or the runtime wrote this send, not a person (see `isNoticeText`). */
  notice: boolean
  /** What goes back in the composer: the original attachment blocks stay, including older spellings. */
  editable: string
  /** What the person asked for, for a reader without the attachments: their paths stay. */
  request: string
  /** The chips the text refers to. */
  inline: InlineParts
}

/** `liftSender`: a later send in a merged bubble keeps its sender attribution inline. */
export function readSend(rawText: string, liftSender: boolean): UserSend {
  const { sender, cleanText: body } = liftSender ? parseSenderPrefix(rawText) : { sender: null, cleanText: rawText }
  const prefix = rawText.slice(0, rawText.length - body.length)
  const { cleanText: afterComputerUse } = parseComputerUseNote(body)
  const { cleanText: afterNote } = parseDictationNote(afterComputerUse)
  const refs: References = { tokens: new Map(), mentions: [], silent: false }
  const authored = chipFormats.reduce((text, format) => format.read(text, refs), afterNote)
  const { cleanText: afterFiles, attachedFiles } = parseAttachedFiles(authored)
  const { cleanText: afterFolders, mountedFolders } = parseMountedFolders(afterFiles)
  const { cleanText: text, context: dashboardContext } = parseDashboardCommentContext(afterFolders)
  return {
    sender,
    mentions: refs.mentions,
    silent: refs.silent,
    attachedFiles,
    mountedFolders,
    dashboardContext,
    text,
    notice: isNoticeText(rawText),
    editable: prefix + authored,
    // A dashboard's diagnostic context and its screenshot are both left out.
    request: prefix + (text === afterFolders ? authored : text),
    inline: new InlineParts(refs.tokens),
  }
}
