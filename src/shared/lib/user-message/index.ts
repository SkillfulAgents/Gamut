import type { ApiMessageContent } from '../types/api'
import { splitSends } from '../utils/message-content'
import { isNoticeText } from './authorship'
import { MessageDraft, type DraftOptions } from './draft'
import { readSend, type UserSend } from './read-send'

export type { UserSend } from './read-send'

/** A transcript turn. Preserve the Markdown for rendering and resolve inline
 * references only at the boundary where a caller needs plain or editable text. */
export class UserMessage {
  /** The SDK can merge queued sends into one turn. Each has its own set of
   * references, even when the same token occurs in several of the sends. */
  readonly sends: readonly UserSend[]
  /** What people wrote: the sends without the notices the runtime merged in
   * with them, or every send of a turn that is only notices. */
  readonly authored: readonly UserSend[]

  private constructor(content: ApiMessageContent) {
    const raws = splitSends(content)
    // The bubble names one sender: whoever wrote the first of the sends a person wrote.
    const first = Math.max(raws.findIndex(raw => !isNoticeText(raw)), 0)
    this.sends = raws.map((raw, index) => readSend(raw, index === first))
    const written = this.sends.filter(send => !send.notice)
    this.authored = written.length ? written : this.sends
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

  get sender() { return this.authored[0].sender }
  get silent() { return this.authored.every(send => send.silent) }
  get attachments() { return this.authored.flatMap(send => send.attachedFiles) }
  get mountedFolders() { return this.authored.flatMap(send => send.mountedFolders) }
  get mentions() { return this.authored.flatMap(send => send.mentions) }

  get markdown() {
    return this.authored.map(send => send.text).filter(Boolean).join('\n')
  }

  get presentationString() {
    return this.authored.map(send => send.inline.present(send.text)).filter(Boolean).join('\n')
  }

  /** The Markdown for the clipboard, where a chip must not name anything internal. */
  get clipboardString() {
    return this.authored.map(send => send.inline.present(send.text, part => part.clipboardText)).filter(Boolean).join('\n')
  }

  /** For a model that names or continues the conversation: who asked for what,
   * with the paths of the files sent along, and nothing meant for the agent only. */
  get requestText() {
    return this.authored.map(send => send.inline.present(send.request)).filter(Boolean).join('\n')
  }

  toDraft(agentId: (slug: string) => string) {
    return this.sends.map(send => send.inline.toDraft(send.editable, agentId)).join('\n')
  }
}
