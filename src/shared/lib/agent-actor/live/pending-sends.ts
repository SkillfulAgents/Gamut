import { parsePageCursor, type PageCursor } from '@shared/lib/services/session-page-cursor'
import { normalizeQueuedCommandEntry } from '@shared/lib/services/session-service'
import type { JsonlEntry } from '@shared/lib/types/agent'
import { parseJsonlLine } from '@shared/lib/utils/file-storage'
import type { TransformedItem } from '@shared/lib/utils/message-transform'
import { iterateLinesBackward } from '../jsonl-files'
import { transcriptPath, type SessionStore } from '../session-store'
import type { PendingMessagesSnapshot, PendingSend, UserMessageEcho } from '../types'

/** The live session's display copies. No history of completed sends. */
export class PendingSends {
  private readonly sends = new Map<string, PendingSend>()
  // No pending send is written before this row. A hint only: a rewrite
  // can move it, so the backward walk checks its ID and position together.
  private checkedBefore?: PageCursor
  private additions = 0

  constructor(private readonly store: SessionStore, private readonly sessionId: string) {}

  add(uuid: string, echo: UserMessageEcho, queued: boolean): void {
    this.additions++
    this.sends.set(uuid, { ...echo, uuid, queued, wroteAt: echo.wroteAt ?? new Date().toISOString() })
  }

  pickedUp(uuid: string): void {
    const send = this.sends.get(uuid)
    if (send && !send.discarded) this.sends.set(uuid, { ...send, pickedUp: true })
  }

  /** A discard is a positive receipt of non-delivery. Keep the text until
   * the sender returns, even if no one was listening to the session. */
  discard(uuid: string): boolean {
    const send = this.sends.get(uuid)
    if (!send) return false
    if (send.readOnly) {
      this.remove(uuid)
      return false
    }
    this.sends.set(uuid, { ...send, discarded: true, pickedUp: undefined })
    return true
  }

  get(uuid: string): PendingSend | undefined {
    return this.sends.get(uuid)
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
    const start = this.checkedBefore
    const additions = this.additions
    const page = await read()
    signal?.throwIfAborted()
    if (pending.size) {
      for (const row of page.messages) {
        if (row.type === 'user') this.persisted(pending, row.id, row.mergedSendUuids)
      }
    }
    // A viewer may have missed the entire page containing the send.
    // Never read beyond this page's start: a concurrent append must
    // not retire the only copy this response can show.
    if (page.nextCursor) {
      const end = parsePageCursor(page.nextCursor)
      if (end.offset !== undefined && (end.id !== start?.id || end.offset !== start.offset)) {
        await this.checkEarlier(pending, start, end.offset, signal)
        signal?.throwIfAborted()
        // A send added during the read wasn't checked, even if its row
        // was already on disk by the time the reader got there.
        if (this.additions === additions) this.checkedBefore = end
      }
    }
    return { ...page, pendingMessages: Array.from(pending.values()) }
  }

  /** Also release written copies when no viewer is reading this session. */
  async confirmWritten(): Promise<void> {
    await this.checkEarlier(new Map(this.sends), this.checkedBefore)
  }

  /** Walk from the newest possible receipt back to the last checked
   * boundary. This costs no file operation on the path to the agent. */
  private async checkEarlier(pending: Map<string, PendingSend>, start?: PageCursor, before?: number, signal?: AbortSignal): Promise<void> {
    let missing = 0
    for (const send of pending.values()) if (!send.discarded) missing++
    if (!missing || before === 0) return
    const path = transcriptPath(this.store, this.sessionId)
    for await (const { line, offset } of iterateLinesBackward(this.store.files, path, signal, before)) {
      const raw = parseJsonlLine<JsonlEntry>(line)
      if (!raw || typeof raw !== 'object') continue
      const entry = normalizeQueuedCommandEntry(raw)
      if (entry.type === 'user' && !('isMeta' in entry && entry.isMeta)) {
        missing -= this.persisted(pending, entry.uuid, entry.mergedSendUuids)
        if (!missing) break
      }
      if (offset === start?.offset && 'uuid' in entry && entry.uuid === start.id) break
    }
  }

  private persisted(pending: Map<string, PendingSend>, id: string, merged?: string[]): number {
    let matched = 0
    for (const uuid of merged ? [id, ...merged] : [id]) {
      const send = pending.get(uuid)
      if (!send) continue
      pending.delete(uuid)
      this.sends.delete(uuid)
      if (!send.discarded) matched++
    }
    return matched
  }
}
