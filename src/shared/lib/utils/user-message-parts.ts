import { parseReference, parseThreadMention, type SideChatReference, type ThreadMention } from './side-chat-reference'
import type { ApiMessageContent } from '@shared/lib/types/api'
import { parseCitations, readableCitations, type Citations } from './citations'
import { parseAttachedFiles, parseMountedFolders } from './attached-files'
import { parseComputerUseNote } from './computer-use-note'
import { parseDashboardCommentContext } from './dashboard-comment'
import { parseDictationNote } from './dictation-note'
import { parseMentions, type Mention } from './mentions'
import { parseSenderPrefix } from './sender-prefix'

export interface UserMessageParts {
  /** Sender lifted from an escaped "\[sender]: " attribution prefix. */
  sender: string | null
  sideChatReference?: SideChatReference
  threadMention?: ThreadMention
  /** The people and agents the message @-mentions, drawn as chips where their names stand. */
  mentions: Mention[]
  citations?: Citations
  /** The message only notified the teammates it tags; the agent did not run. */
  silent: boolean
  attachedFiles: string[]
  mountedFolders: { containerPath: string; hostPath: string }[]
  /** What a dashboard comment told the agent beside the comment itself, folded in the bubble. */
  dashboardContext: string | null
  /** The message text with every structured block above removed. */
  text: string
}

// Recovery and session naming still need the attachment and folder blocks.
export function parseComposerMessage(text: string) {
  const { cleanText: afterComputerUse } = parseComputerUseNote(text)
  const { cleanText: afterNote } = parseDictationNote(afterComputerUse)
  const { cleanText: afterMentions, mentions, silent } = parseMentions(afterNote)
  return { ...parseCitations(afterMentions), mentions, silent }
}

export function parseUserMessageParts(rawText: string, { liftSender = true } = {}): UserMessageParts {
  const shared = parseReference(rawText)
  const invocation = shared ? null : parseThreadMention(rawText)
  rawText = shared?.cleanText ?? invocation?.cleanText ?? rawText
  const { sender, cleanText: afterSender } = liftSender
    ? parseSenderPrefix(rawText)
    : { sender: null, cleanText: rawText }
  const { cleanText: afterCitations, citations, mentions, silent } = parseComposerMessage(afterSender)
  const { cleanText: afterFiles, attachedFiles } = parseAttachedFiles(afterCitations)
  const { cleanText: afterFolders, mountedFolders } = parseMountedFolders(afterFiles)
  const { cleanText: text, context: dashboardContext } = parseDashboardCommentContext(afterFolders)
  return {
    ...(shared && { sideChatReference: shared.card }),
    ...(invocation && { threadMention: invocation.mention }),
    sender,
    mentions,
    ...(citations && { citations }),
    silent,
    attachedFiles,
    mountedFolders,
    dashboardContext,
    text,
  }
}

/** Each send has its own citation numbering and mention names. */
export function parseUserSends({ text, sendOffsets }: ApiMessageContent): UserMessageParts[] {
  if (!sendOffsets?.length) return [parseUserMessageParts(text)]
  let start = 0
  return [...sendOffsets, text.length].map((end, index) => {
    const send = text.slice(start, end)
    start = end
    // The SDK appends a newline between blocks. It isn't part of the metadata.
    const body = end < text.length ? send.replace(/\n$/, '') : send
    // The bubble has one sender label. Later attributions must stay inline.
    return parseUserMessageParts(body, { liftSender: index === 0 })
  })
}

export function readableUserSends(sends: UserMessageParts[]) {
  return sends
    .map((send) => readableCitations(send.text, send.citations))
    .filter(Boolean)
    .join('\n')
}
