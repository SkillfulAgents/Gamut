import { agentFinishedNotice } from './agent-finished'
import { integrationMessage } from './integration'
import { connectionReplacementNotice } from './connection-replacement'
import { compactCommand } from './compact'
import { interruptMarker } from './interrupt'
import { scriptFinishedNotice } from './script-finished'
import { signInMethodRequestNotice } from './sign-in-method-request'
import { slashCommand } from './slash-command'
import { systemMessage } from './system'
import { voiceModeNotice } from './voice-mode'
import type { UserMessageKindSpec } from './types'
import type { ApiMessage } from '@shared/lib/types/api'
import { splitSends } from '@shared/lib/utils/message-content'

export type { UserMessageKind, UserMessageKindSpec, UserMessageRenderProps } from './types'

/** Default: a Markdown bubble, always shown. */
export const plainMessage: UserMessageKindSpec = {
  kind: 'plain',
  match: () => true,
  hidden: false,
}

/**
 * Registry of user-message kinds, first match wins. Metadata kinds are tried
 * before any text. Among text kinds the order is deliberate: visible system
 * notices first, then the hidden system prefix, then exact prefixes, then the
 * broad "/" catch-all. Adding a kind is one spec file plus one entry here.
 */
export const USER_MESSAGE_KINDS: readonly UserMessageKindSpec[] = [
  integrationMessage,
  voiceModeNotice,
  connectionReplacementNotice,
  agentFinishedNotice,
  scriptFinishedNotice,
  systemMessage,
  signInMethodRequestNotice,
  interruptMarker,
  compactCommand,
  slashCommand,
]

/** Classify raw message text. Returns the shared spec object, no allocation. */
export function classifyUserText(text: string): UserMessageKindSpec {
  return USER_MESSAGE_KINDS.find((spec) => spec.match(text)) ?? plainMessage
}

interface MessageInput {
  type: string
  content?: Partial<ApiMessage['content']> | string | null
  integration?: ApiMessage['integration']
}

interface UserMessageMatch {
  spec: UserMessageKindSpec
  /** The send that selected this kind. Metadata kinds use the whole message. */
  text?: string
}

/**
 * Prefer the person's bubble over any notice merged into the same turn.
 * A standalone row needs the exact send that matched, even when a hidden
 * notice precedes it or another notice follows it.
 */
export function matchUserMessage(m: MessageInput, sends?: readonly string[]): UserMessageMatch {
  if (m.type !== 'user') return { spec: plainMessage }
  const byMetadata = USER_MESSAGE_KINDS.find((spec) => spec.matchMessage?.(m))
  if (byMetadata) return { spec: byMetadata }
  if (!sends) {
    if (typeof m.content !== 'object' || !m.content) return { spec: plainMessage }
    sends = splitSends({ ...m.content, text: m.content.text ?? '' })
  }
  let fallback: UserMessageMatch | undefined
  for (const text of sends) {
    const spec = classifyUserText(text)
    if (!spec.hidden && (spec.chrome ?? 'bubble') === 'bubble') return { spec, text }
    if (!fallback || (fallback.spec.hidden && !spec.hidden)) fallback = { spec, text }
  }
  return fallback ?? { spec: plainMessage }
}

export function classifyUserMessage(m: MessageInput, sends?: readonly string[]): UserMessageKindSpec {
  return matchUserMessage(m, sends).spec
}
