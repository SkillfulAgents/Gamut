import type { ApiMessageContent } from '../types/api'
import { parseUserSend } from '../utils/user-message-parts'
import { MessageDraft, type DraftOptions } from './draft'
import { InlineParts } from './inline-parts'

function readSend(raw: string, index: number) {
  const { parts, editable, title } = parseUserSend(raw, index === 0)
  return { ...parts, editable, title, inline: new InlineParts(parts.mentions, parts.text, parts.citations) }
}

// The SDK can merge queued sends into one user turn. Each has a separate set
// of references, even when the same token occurs in several of the sends.
function splitSends({ text, sendOffsets }: ApiMessageContent) {
  if (!sendOffsets?.length) return [text]
  let start = 0
  return [...sendOffsets, text.length].map(end => {
    const block = text.slice(start, end)
    start = end
    return end < text.length ? block.replace(/\n$/, '') : block
  })
}

export type UserSend = ReturnType<typeof readSend>

/** A transcript turn. Preserve the Markdown for rendering and resolve inline
 * references only at the boundary where a caller needs plain or editable text. */
export class UserMessage {
  readonly sends: readonly UserSend[]

  private constructor(content: ApiMessageContent) {
    this.sends = splitSends(content).map(readSend)
  }

  static fromAgentText(text: string) {
    return new UserMessage({ text })
  }

  static fromContent(content: ApiMessageContent) {
    return new UserMessage(content)
  }

  static fromDraft(text: string, options: DraftOptions = {}) {
    return new MessageDraft(text, options)
  }

  get sender() { return this.sends[0].sender }
  get silent() { return this.sends.every(send => send.silent) }
  get attachments() { return this.sends.flatMap(send => send.attachedFiles) }
  get mountedFolders() { return this.sends.flatMap(send => send.mountedFolders) }
  get mentions() { return this.sends.flatMap(send => send.mentions) }

  get markdown() {
    return this.sends.map(send => send.text).filter(Boolean).join('\n')
  }

  get presentationString() {
    return this.sends.map(send => send.inline.present(send.text)).filter(Boolean).join('\n')
  }

  // Naming keeps attachment paths for file-only requests. A dashboard's
  // diagnostic context and its screenshot are both excluded.
  get titleText() {
    return this.sends.map(send => send.inline.present(send.title))
      .filter(Boolean).join('\n')
  }

  toDraft(agentId: (slug: string) => string) {
    return this.sends.map(send => send.inline.toDraft(send.editable, agentId)).join('\n')
  }
}
