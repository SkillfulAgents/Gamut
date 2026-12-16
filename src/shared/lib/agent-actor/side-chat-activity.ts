import { normalizeQueuedCommandEntry } from '@shared/lib/services/session-service'
import { transcriptPath, type SessionStore } from './session-store'
import { iterateLinesBackward } from './jsonl-files'
import { parseJsonlLine } from '@shared/lib/utils/file-storage'
import type { JsonlEntry } from '@shared/lib/types/agent'
import { restoreSideChatSend, readSideChatTurns, sideChatTurn, type SideChatTurn } from '@shared/lib/services/side-chat-context'
import { sideChatActivity, readCount } from '@shared/lib/services/side-chat-activity'

export async function* childEntries(store: SessionStore, sessionId: string) {
  for await (const { line } of iterateLinesBackward(store.files, transcriptPath(store, sessionId))) {
    const raw = parseJsonlLine<JsonlEntry>(line)
    const row = raw && normalizeQueuedCommandEntry(raw)
    if (row && (row.type === 'user' || row.type === 'assistant')) yield restoreSideChatSend(row)
  }
}

export function readChildPage(
  store: SessionStore,
  sessionId: string,
  first: string,
  before?: string,
  through?: string,
) {
  return readSideChatTurns(childEntries(store, sessionId), first, before, through)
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
  for await (const row of childEntries(store, sessionId)) {
    const turn = sideChatTurn(row, initialMessageUuid)
    if (!turn) continue
    if (turn.uuid !== prior?.lastMessageUuid) {
      if (prior && turn.uuid === initialMessageUuid) return
      count++
      latest ??= turn
      if (turn.uuid !== initialMessageUuid) continue
    }
    if (!latest) return
    const activity = sideChatActivity(count, latest.uuid, latest.timestamp, latest.text)
    await store.index.update(sessionId, (current) => {
      // A newer terminal event or deletion can overtake a slow transcript read.
      const previous = current?.meta
      if (
        !previous?.sideChat ||
        previous.creationSetup?.initialMessageUuid !== initialMessageUuid ||
        (previous.sideChatActivity?.replyCount ?? 0) >= count
      )
        return null
      return { ...previous, sideChatActivity: activity }
    })
    return
  }
}

export async function recordSideChatRead(
  store: SessionStore,
  sessionId: string,
  parentSessionId: string,
  userId: string,
  throughMessageUuid: string,
) {
  let accepted = false
  await store.index.update(sessionId, (current) => {
    // This callback can be retried on contention. Revalidate the cursor each time.
    accepted = false
    const meta = current?.meta
    if (
      !meta?.sideChat ||
      meta.sideChat.parentSessionId !== parentSessionId ||
      meta.sideChat.pending ||
      meta.sideChatActivity?.lastMessageUuid !== throughMessageUuid
    )
      return null
    accepted = true
    const count = meta.sideChatActivity.replyCount
    if (readCount(meta, userId) >= count) return null
    return { ...meta, sideChatReadCounts: { ...meta.sideChatReadCounts, [userId]: count } }
  })
  return accepted
}
