import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { AgentOperations } from '../agent-actor'
import { db } from '../db'
import { insertInBatches } from '../db/batch'
import { sessionThreadReplies as replies, sessionThreads as threads, user } from '../db/schema'
import type { SessionMetadataMap } from '../types/agent'
import { parseMentions } from '../utils/mentions'
import type { ZipReader } from '../utils/zip'
import { belongsToThread } from './thread-schema'
import { THREAD_ARCHIVE_DIR, THREAD_ARCHIVE_MAX_BYTES, THREAD_ARCHIVE_PAGE, threadArchivePage } from './thread-archive-schema'

/** Page in thread index order. The receiving host allocates its own positions in this order. */
export async function exportThreadHistory(
  actor: AgentOperations,
  metadata: SessionMetadataMap,
  append: (name: string, data: string) => Promise<boolean>,
  signal?: AbortSignal,
) {
  const agentSlug = actor.slug
  // A crash can leave an accepted opening in the index before SQL binds
  // the child. Only the exact creation receipt can close that gap.
  const key = (session: string, thread: string) => JSON.stringify([session, thread])
  const children = new Map<string, string>()
  for (const [id, { sideChat }] of Object.entries(metadata)) {
    if (!sideChat || sideChat.pending || sideChat.preparing) continue
    const thread = key(sideChat.parentSessionId, sideChat.discussionId)
    if (children.has(thread)) throw new Error('Ambiguous thread binding')
    children.set(thread, id)
  }
  let childId: string | null = null
  let opening: string | undefined
  let cursor: Pick<typeof replies.$inferSelect, 'sessionId' | 'discussionId' | 'position'> | undefined
  for (let page = 0; !signal?.aborted; page++) {
    const rows = await db.select({
      sessionId: replies.sessionId, discussionId: replies.discussionId, position: replies.position,
      anchorMessageUuid: threads.anchorMessageUuid, childId: threads.childId, started: threads.createdAt,
      model: threads.model, effort: threads.effort, speed: threads.speed,
      id: replies.id, createdAt: replies.createdAt, text: replies.text,
      importedAuthor: replies.importedAuthor, author: user.name,
      deliveryUuid: replies.deliveryUuid, invocationStatus: replies.invocationStatus,
    }).from(replies).innerJoin(threads, and(
      eq(threads.agentSlug, replies.agentSlug), eq(threads.sessionId, replies.sessionId), eq(threads.discussionId, replies.discussionId),
    )).leftJoin(user, eq(user.id, replies.userId))
      .where(and(eq(replies.agentSlug, agentSlug), cursor ?
        sql`(${replies.sessionId}, ${replies.discussionId}, ${replies.position}) > (${cursor.sessionId}, ${cursor.discussionId}, ${cursor.position})`
        : undefined))
      .orderBy(asc(replies.sessionId), asc(replies.discussionId), asc(replies.position)).limit(THREAD_ARCHIVE_PAGE).all()
    if (!rows.length) return

    const records = []
    for (const row of rows) {
      const { sessionId, discussionId, anchorMessageUuid, model, effort, speed } = row
      const start = cursor?.sessionId !== sessionId || cursor.discussionId !== discussionId
      cursor = row
      if (start) {
        childId = children.get(key(sessionId, discussionId)) ?? null
        if (childId !== row.childId) {
          const receipt = childId ? metadata[childId].creationSetup : undefined
          if (row.childId || !childId || !receipt?.requestId ||
              !belongsToThread(metadata[childId].sideChat, row, anchorMessageUuid)) {
            throw new Error('Thread changed during export. Retry the export.')
          }
          const match = await db.select({ id: replies.id }).from(replies).where(and(
            eq(replies.agentSlug, agentSlug), eq(replies.sessionId, sessionId),
            eq(replies.discussionId, discussionId), eq(replies.id, receipt.requestId),
            isNull(replies.deliveryUuid), inArray(replies.invocationStatus, ['reserving', 'pending', 'uncertain', 'delivered']),
          )).get()
          if (!match) throw new Error('Missing thread opening receipt')
        }
        opening = childId ? metadata[childId].creationSetup?.requestId : undefined
      }
      // Pickup may precede the SQL acknowledgment. An unpicked queue cannot
      // resume on import, but absence of a receipt cannot prove cancellation.
      const status = row.invocationStatus
      const ambiguous = status === 'pending' || status === 'uncertain'
      let delivered = status === 'delivered' || (row.id === opening && (ambiguous || status === 'reserving'))
      if (childId && row.deliveryUuid && (ambiguous || status === 'queued')) {
        const send = await actor.messages.findLastEntry(childId, { kind: 'user', uuid: row.deliveryUuid, includeMerged: true })
        delivered = send?.type === 'user' && !send.forkedFrom
      }
      records.push({
        thread: start ? {
          sessionId, discussionId, anchorMessageUuid, model, effort, speed, createdAt: row.started.toISOString(),
          childId,
        } : undefined,
        id: row.id, createdAt: row.createdAt.toISOString(), text: parseMentions(row.text).cleanText,
        importedAuthor: row.importedAuthor || row.author || 'Teammate',
        invocationStatus: delivered ? 'delivered' : ambiguous ? 'uncertain' : status ? 'cancelled' : null,
        deliveryUuid: delivered ? row.deliveryUuid : null,
      })
    }
    const data = JSON.stringify(threadArchivePage.parse(records))
    if (Buffer.byteLength(data) > THREAD_ARCHIVE_MAX_BYTES) throw new Error('Thread history page is too large')
    if (!await append(`${THREAD_ARCHIVE_DIR}/${page}.json`, data)) return
    if (rows.length < THREAD_ARCHIVE_PAGE) return
  }
}

/** The provisional agent is discarded by the importer if any entry fails validation. */
export async function importThreadHistory(
  actor: AgentOperations, reader: ZipReader, entries: string[], remainingBytes: number,
) {
  if (!entries.length) return
  const { metadata, unregisteredIds } = await actor.sessions.exportMetadata()
  if (!metadata) throw new Error('Cannot verify imported thread history')
  const parents = new Set([...Object.keys(metadata), ...unregisteredIds])
  const agentSlug = actor.slug
  let current: typeof threads.$inferInsert | undefined
  for (const name of entries) {
    const bytes = await reader.readEntry(name, Math.min(remainingBytes, THREAD_ARCHIVE_MAX_BYTES))
    remainingBytes -= bytes.length
    let records
    try {
      records = threadArchivePage.parse(JSON.parse(bytes.toString('utf8')))
    } catch {
      throw new Error('Invalid thread history page')
    }
    const headers: (typeof threads.$inferInsert)[] = []
    const messages: (typeof replies.$inferInsert)[] = []
    for (const { thread, ...row } of records) {
      if (thread) {
        const { childId, sessionId, anchorMessageUuid } = thread
        if (!parents.has(sessionId) || metadata[sessionId]?.sideChat) throw new Error('Missing thread parent')
        if (childId) {
          const side = metadata[childId]?.sideChat
          if (!belongsToThread(side, thread, anchorMessageUuid))
            throw new Error('Invalid thread binding')
        }
        current = { ...thread, agentSlug, createdAt: new Date(thread.createdAt) }
        headers.push(current)
      }
      if (!current) throw new Error('Missing thread header')
      messages.push({
        ...row, sessionId: current.sessionId, discussionId: current.discussionId, agentSlug,
        text: parseMentions(row.text).cleanText, createdAt: new Date(row.createdAt),
        deliveryUuid: row.invocationStatus === 'delivered' ? row.deliveryUuid : null,
      })
    }
    await insertInBatches(headers, 11, group => db.insert(threads).values(group))
    await insertInBatches(messages, 11, group => db.insert(replies).values(group))
  }
}
