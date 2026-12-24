import { parsePageCursor } from '@shared/lib/services/session-page-cursor'
import { streamSessionMessagesWithCompact } from '@shared/lib/services/session-service'
import type { TransformedItem } from '@shared/lib/utils/message-transform'
import { transcriptPath, type SessionStore } from '../session-store'
import type { PendingMessagesSnapshot, PendingSend, UserMessageEcho } from '../types'

interface Outstanding {
  message: PendingSend
  /** No row written before this send can be its receipt. */
  from: number
}

/** The live session's display copies. No history of completed sends. */
export class PendingSends {
  private readonly sends = new Map<string, Outstanding>()

  constructor(private readonly store: SessionStore, private readonly sessionId: string) {}

  add(uuid: string, echo: UserMessageEcho, queued: boolean, from: number): void {
    this.sends.set(uuid, {
      message: { ...echo, uuid, queued, wroteAt: echo.wroteAt ?? new Date().toISOString() },
      from,
    })
  }

  pickedUp(uuid: string): void {
    const send = this.sends.get(uuid)
    if (send && !send.message.discarded) send.message = { ...send.message, pickedUp: true }
  }

  /** A discard is a positive receipt of non-delivery. Keep the text until
   * the sender returns, even if no one was listening to the session. */
  discard(uuid: string): boolean {
    const send = this.sends.get(uuid)
    if (!send) return false
    if (send.message.readOnly) {
      this.remove(uuid)
      return false
    }
    send.message = { ...send.message, discarded: true, pickedUp: undefined }
    return true
  }

  get(uuid: string): PendingSend | undefined {
    return this.sends.get(uuid)?.message
  }

  remove(uuid: string): boolean {
    return this.sends.delete(uuid)
  }

  /**
   * Freeze the queue BEFORE opening the transcript. A concurrent reader or
   * turn end may see a later write and retire a send while this read is in
   * flight. This reader must still show its copy unless it saw the row too.
   */
  async withMessages<T extends { messages: TransformedItem[]; nextCursor?: string | null }>(
    read: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T & PendingMessagesSnapshot> {
    const pending = new Map(this.sends)
    const page = await read()
    signal?.throwIfAborted()
    if (pending.size) {
      for (const row of page.messages) {
        if (row.type !== 'user') continue
        this.persisted(pending, row.id, row.mergedSendUuids)
      }
      // A viewer returning after a long absence may have missed the entire
      // page containing the send. Only inspect bytes *before* this page:
      // a newer append must not remove the only copy in this response.
      const end = page.nextCursor && parsePageCursor(page.nextCursor).offset
      if (end && pending.size) {
        await this.checkRange(pending, end, signal)
        // A cursor is a line boundary, so even a long-lived queue need
        // never scan these bytes again. A raw file size, in contrast,
        // may land mid-write and is unsafe as a checkpoint.
        for (const send of pending.values()) send.from = Math.max(send.from, end)
      }
    }
    return { ...page, pendingMessages: Array.from(pending.values(), ({ message }) => message) }
  }

  /** Also release written copies when no viewer is reading this session. */
  async confirmWritten(): Promise<void> {
    const pending = new Map([...this.sends].filter(([, send]) => !send.message.discarded))
    if (!pending.size) return
    const stat = await this.store.files.stat(transcriptPath(this.store, this.sessionId))
    if (stat) await this.checkRange(pending, stat.size)
  }

  private async checkRange(pending: Map<string, Outstanding>, end: number, signal?: AbortSignal): Promise<void> {
    let start = end
    for (const send of pending.values()) {
      if (!send.message.discarded) start = Math.min(start, send.from)
    }
    if (start === end) return
    for await (const entry of streamSessionMessagesWithCompact(this.store, this.sessionId, { start, end }, signal)) {
      if (entry.type === 'user' && !('isMeta' in entry && entry.isMeta)) this.persisted(pending, entry.uuid, entry.mergedSendUuids)
      if (!pending.size) break
    }
  }

  private persisted(pending: Map<string, Outstanding>, id: string, merged?: string[]): void {
    for (const uuid of merged ? [id, ...merged] : [id]) {
      const send = pending.get(uuid)
      if (!send) continue
      pending.delete(uuid)
      if (this.sends.get(uuid) === send) this.sends.delete(uuid)
    }
  }
}
