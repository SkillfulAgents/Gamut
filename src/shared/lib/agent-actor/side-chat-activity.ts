import { normalizeQueuedCommandEntry, type TranscriptFile } from '@shared/lib/services/session-service'
import { transcriptPath, type SessionStore } from './session-store'
import { isAbsentFile, iterateLinesBackward } from './jsonl-files'
import { parseJsonlLine } from '@shared/lib/utils/file-storage'
import type { JsonlEntry } from '@shared/lib/types/agent'
import { childMessage, groupedChildRows, isChildOpening, readSideChatTurns, sideChatTurn, type SideChatTurn, type ThreadThrough } from '@shared/lib/services/side-chat-context'
import { sideChatActivity } from '@shared/lib/services/side-chat-activity'

/** Cache only an offset per actor. Re-read and validate the entire row on
 * every hit because removal and retention can rewrite a transcript in place. */
function threadRowReader(store: SessionStore) {
  const hints = new Map<string, { offset: number; length: number }>()
  return async (sessionId: string, uuid: string, opening: boolean, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    const path = transcriptPath(store, sessionId)
    const key = JSON.stringify([sessionId, uuid])
    const match = (line: Buffer, offset: number) => {
      const raw = parseJsonlLine<JsonlEntry>(line)
      const row = raw && normalizeQueuedCommandEntry(raw)
      if (row?.type !== 'user' && row?.type !== 'assistant') return
      if (opening
        ? row.type !== 'user' || !isChildOpening(row, uuid) || !childMessage(row, uuid)
        : row.uuid !== uuid) return
      return { path, offset, row }
    }
    const hint = hints.get(key)
    if (hint) {
      try {
        const file = await store.files.open(path)
        try {
          const prefix = hint.offset > 0 ? 1 : 0
          const bytes = Buffer.from(await file.readAt(hint.offset - prefix, prefix + hint.length + 1, signal))
          signal?.throwIfAborted()
          if ((!prefix || bytes[0] === 10) && bytes[prefix + hint.length] === 10) {
            const found = match(bytes.subarray(prefix, prefix + hint.length), hint.offset)
            if (found) return found
          }
        } finally {
          await file.close()
        }
      } catch (error) {
        if (isAbsentFile(error)) return
        throw error
      }
      hints.delete(key)
    }
    const needle = Buffer.from(uuid)
    for await (const { line, offset } of iterateLinesBackward(store.files, path, signal)) {
      if (!line.includes(needle)) continue
      const found = match(line, offset)
      if (!found) continue
      if (hints.size >= 128) hints.delete(hints.keys().next().value!)
      hints.set(key, { offset, length: line.length })
      return found
    }
  }
}

export function threadSourceReader(store: SessionStore) {
  const find = threadRowReader(store)
  return async (sessionId: string, uuid: string) => (await find(sessionId, uuid, false))?.row ?? null
}

export function childTranscriptReader(store: SessionStore) {
  const find = threadRowReader(store)
  return async (sessionId: string, first: string, signal?: AbortSignal): Promise<TranscriptFile | undefined> => {
    const found = await find(sessionId, first, true, signal)
    if (found) return { path: found.path, label: 'thread ' + sessionId, child: { first, offset: found.offset } }
  }
}

async function* childEntries(store: SessionStore, sessionId: string, lowerBound = 0) {
  for await (const { line } of iterateLinesBackward(store.files, transcriptPath(store, sessionId), undefined, lowerBound)) {
    const raw = parseJsonlLine<JsonlEntry>(line)
    const row = raw && normalizeQueuedCommandEntry(raw)
    if (row && (row.type === 'user' || row.type === 'assistant')) yield row
  }
}

export function readChildPage(
  store: SessionStore,
  sessionId: string,
  first: string,
  through?: ThreadThrough,
  assistantOnly = false,
  verifiedOffset?: number,
) {
  return readSideChatTurns(
    childEntries(store, sessionId, verifiedOffset), first, through, assistantOnly, verifiedOffset !== undefined,
  )
}

/** A terminal event scans only the new suffix. Do not publish anything until we
 * find a previously verified cursor or the first accepted question. */
export async function refreshSideChatActivity(store: SessionStore, sessionId: string) {
  const meta = (await store.index.get(sessionId))?.meta
  if (!meta?.sideChat || !meta.creationSetup) return
  const { initialMessageUuid } = meta.creationSetup
  const prior = meta.sideChatActivity
  let count = prior?.replyCount ?? 0
  let latest: SideChatTurn | undefined
  for await (const row of groupedChildRows(childEntries(store, sessionId), initialMessageUuid)) {
    const turn = sideChatTurn(row, initialMessageUuid)
    if (!turn) continue
    const opening = isChildOpening(row, initialMessageUuid)
    if (turn.uuid !== prior?.lastMessageUuid && !(opening && prior?.lastMessageUuid === initialMessageUuid)) {
      if (prior && opening) return
      // SQL counts every human reply, including merged runtime deliveries.
      if (turn.type === 'assistant') {
        count++
        latest ??= turn
      }
      if (!opening) continue
    }
    if (!latest && turn.type !== 'assistant') return
    latest ??= turn
    const activity = sideChatActivity(count, latest.uuid, latest.timestamp, latest.text)
    // A later block can extend the same answer without adding another
    // unread message. Never let a slower read replace a longer preview.
    const advances = (saved: typeof prior) => !saved || saved.replyCount < count || (
      saved.replyCount === count && saved.lastMessageUuid === activity.lastMessageUuid &&
      activity.preview.length > saved.preview.length && activity.preview.startsWith(saved.preview)
    )
    if (!advances(prior)) return
    await store.index.update(sessionId, (current) => {
      // A newer terminal event or deletion can overtake a slow transcript read.
      const previous = current?.meta
      if (
        !previous?.sideChat ||
        previous.creationSetup?.initialMessageUuid !== initialMessageUuid ||
        !advances(previous.sideChatActivity)
      )
        return null
      return { ...previous, sideChatActivity: activity }
    })
    return
  }
}
