import { visibleThreadSource } from '../services/side-chat-context'
import { isAuthMode } from '@shared/lib/auth/mode'
import { fromStoredRuntimeOptions, type RuntimeOptions } from '@shared/lib/container/runtime-options'
import { mentionPreview } from '@shared/lib/utils/mentions'
import { messageTextContent } from '@shared/lib/utils/message-transform'
import { and, asc, desc, eq, exists, isNull, gte, inArray, isNotNull, lt, lte, ne, notExists, or, sql } from 'drizzle-orm'
import type { AgentOperations } from '@shared/lib/agent-actor'
import { inList } from '@shared/lib/db/bound-parameters'
import { db } from '@shared/lib/db'
import { batch, changesOf, insertWhere } from '@shared/lib/db/batch'
import { agentAcl, llmConnections, messageAuthor, sessionThreadReads, sessionThreadReplies, sessionThreads } from '@shared/lib/db/schema'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import {
  THREAD_SUMMARY_FACES,
  sessionThreadTaggedSchema,
  type ThreadInvocationStatus,
  type ThreadPerson,
  type ThreadReply,
  type ThreadAnchor,
} from './thread-schema'

/**
 * Teammate replies live beside a session's transcript. Every read
 * and write names the agent as well as the session, whose id is unique only
 * within an agent.
 */

export interface ThreadKey {
  agentSlug: string
  sessionId: string
  discussionId: string
}

export class ThreadReplyConflict extends Error {
  constructor() {
    super('Reply conflict')
  }
}

/** A stored tagged list; one that no longer reads is treated as empty, not an error. */
function readTagged(json: string): string[] {
  try {
    return sessionThreadTaggedSchema.parse(JSON.parse(json))
  } catch {
    return []
  }
}

function person(profile: ThreadPerson | undefined): ThreadPerson | null {
  return profile ? { id: profile.id, name: profile.name, image: profile.image ?? null, avatarColor: profile.avatarColor } : null
}

/** Who wrote a user message in this session, when a person did. */
export async function getMessageAuthorUserId(agentSlug: string, sessionId: string, messageUuid: string): Promise<string | null> {
  const row = await db
    .select({ userId: messageAuthor.userId })
    .from(messageAuthor)
    .where(and(
      eq(messageAuthor.id, messageUuid),
      eq(messageAuthor.agentSlug, agentSlug),
      eq(messageAuthor.sessionId, sessionId),
      isNotNull(messageAuthor.userId),
    ))
    .get()
  return row?.userId ?? null
}

/** Source visibility is shared by the drawer, first reply and main-chat reference. */
export async function getThreadSource(
  actor: AgentOperations, sessionId: string, anchorMessageUuid: string, options: { preview?: boolean } = {},
) {
  const entry = await actor.messages.findLastEntry(sessionId, { kind: 'message', uuid: anchorMessageUuid })
  if (!entry || entry.uuid !== anchorMessageUuid || !visibleThreadSource(entry)) return null
  if (entry.type === 'assistant') {
    // Reply validation can stop at a visible first block. For a preview,
    // collect the remaining blocks even when the first one already has text.
    if (!(options.preview && entry.message.id) && messageTextContent(entry).text.trim()) return { author: null, entry }
    const source = await actor.messages.sideChatContext(sessionId, anchorMessageUuid)
    if (!source) return null
    return { author: null, entry: { ...entry, message: { ...entry.message, content: source.anchor } } }
  }
  const author = isAuthMode() ? await getMessageAuthorUserId(actor.slug, sessionId, anchorMessageUuid) : 'local'
  if (author) return { author, entry }
  // A full import preserves the source transcript but cannot assign an
  // author from another workspace. Only allow an already imported anchor.
  const t = sessionThreads
  const r = sessionThreadReplies
  const imported = await db.select({ id: t.discussionId }).from(t).innerJoin(r, and(
    eq(t.agentSlug, r.agentSlug), eq(t.sessionId, r.sessionId), eq(t.discussionId, r.discussionId),
  )).where(and(
    eq(t.agentSlug, actor.slug), eq(t.sessionId, sessionId), eq(t.anchorMessageUuid, anchorMessageUuid),
    isNotNull(r.importedAuthor),
  )).limit(1).get()
  return imported ? { author: null, entry } : null
}

function threadWriters(agentSlug: string, sessionId: string, viewerId: string) {
  const r = sessionThreadReplies
  const seen = sessionThreadReads
  return db.select({
    discussionId: r.discussionId,
    userId: r.userId,
    agentReadCount: sql<number>`coalesce(max(${seen.agentReadCount}), 0)`.as('agent_read_count'),
    latest: sql<number>`max(${r.position})`.as('latest'),
    replies: sql<number>`count(*)`.as('replies'),
    unread: sql<number>`count(*) filter (where ${r.userId} <> ${viewerId}
      and ${r.position} > coalesce(${seen.throughPosition}, 0))`.as('unread'),
  }).from(r).leftJoin(seen, and(
    eq(seen.agentSlug, r.agentSlug), eq(seen.sessionId, r.sessionId),
    eq(seen.discussionId, r.discussionId), eq(seen.userId, viewerId),
  )).where(and(eq(r.agentSlug, agentSlug), eq(r.sessionId, sessionId)))
    .groupBy(r.discussionId, r.userId)
    .as('writers')
}

// Message badges only need routing and counts. Keep previews and member
// hydration off the main session's read path.
export async function listThreadAnchors(agentSlug: string, sessionId: string, viewerId: string) {
  const writers = threadWriters(agentSlug, sessionId, viewerId)
  const t = sessionThreads
  return db.select({
    discussionId: t.discussionId,
    anchorMessageUuid: t.anchorMessageUuid,
    childId: t.childId,
    model: t.model,
    replyCount: sql<number>`sum(${writers.replies})`,
    unreadCount: sql<number>`sum(${writers.unread})`,
    agentReadCount: sql<number>`max(${writers.agentReadCount})`,
  }).from(writers).innerJoin(t, and(
    eq(t.agentSlug, agentSlug), eq(t.sessionId, sessionId), eq(t.discussionId, writers.discussionId),
  )).groupBy(t.discussionId)
}

/** Rank distinct writers first, so only a bounded preview and three faces leave SQL. */
export function threadSummariesQuery(agentSlug: string, sessionId: string, viewerId: string) {
  const r = sessionThreadReplies
  const writers = threadWriters(agentSlug, sessionId, viewerId)
  const partition = sql`partition by ${writers.discussionId}`
  const ranked = db.select({
    userId: writers.userId,
    agentReadCount: writers.agentReadCount,
    position: sql<number>`max(${writers.latest}) over (${partition})`.as('last_position'),
    replyCount: sql<number>`sum(${writers.replies}) over (${partition})`.as('reply_count'),
    unreadCount: sql<number>`sum(${writers.unread}) over (${partition})`.as('unread_count'),
    rank: sql<number>`row_number() over (${partition} order by ${writers.latest} desc)`.as('rank'),
  }).from(writers).as('ranked')
  return db.select({
    discussionId: r.discussionId,
    anchorMessageUuid: sessionThreads.anchorMessageUuid,
    model: sessionThreads.model,
    childId: sessionThreads.childId,
    lastReplyAt: r.createdAt,
    lastReplyText: sql<string>`substr(${r.text}, 1, 240)`,
    replyCount: ranked.replyCount,
    unreadCount: ranked.unreadCount,
    agentReadCount: ranked.agentReadCount,
    userId: ranked.userId,
  }).from(ranked).innerJoin(r, eq(r.position, ranked.position))
    .innerJoin(sessionThreads, and(
      eq(sessionThreads.agentSlug, r.agentSlug), eq(sessionThreads.sessionId, r.sessionId),
      eq(sessionThreads.discussionId, r.discussionId),
    ))
    .where(lte(ranked.rank, THREAD_SUMMARY_FACES))
    .orderBy(desc(r.position), asc(ranked.rank))
}

type StoredSummary = ThreadAnchor & {
  agentReadCount: number
  lastReplyAt: string
  lastReplyText: string
  repliers: ThreadPerson[]
}

export async function listThreadSummaries(agentSlug: string, sessionId: string, viewerId: string): Promise<StoredSummary[]> {
  const rows = await threadSummariesQuery(agentSlug, sessionId, viewerId).all()
  const profiles = await getUserSummaries(rows.flatMap(row => row.userId ? [row.userId] : []))
  const threads = new Map<string, StoredSummary>()
  for (const { userId, lastReplyAt, ...summary } of rows) {
    const thread: StoredSummary = threads.get(summary.discussionId) ?? {
      ...summary,
      lastReplyText: mentionPreview(summary.lastReplyText),
      lastReplyAt: lastReplyAt.toISOString(),
      repliers: [],
      model: summary.model ?? undefined, childId: summary.childId ?? undefined,
    }
    const face = userId && person(profiles.get(userId))
    if (face) thread.repliers.push(face)
    threads.set(summary.discussionId, thread)
  }
  return [...threads.values()]
}

function inThread(key: ThreadKey) {
  return and(
    eq(sessionThreadReplies.agentSlug, key.agentSlug),
    eq(sessionThreadReplies.sessionId, key.sessionId),
    eq(sessionThreadReplies.discussionId, key.discussionId),
  )
}

// The stored position orders display, shares and read receipts. Resolve IDs
// within their own thread so a foreign cursor can never widen a share.
function positionOf(key: ThreadKey, id: string) {
  return db.select({ position: sessionThreadReplies.position }).from(sessionThreadReplies)
    .where(and(inThread(key), eq(sessionThreadReplies.id, id)))
}

export function replyIdsThrough(key: ThreadKey, through: string) {
  return db.select({ id: sessionThreadReplies.id }).from(sessionThreadReplies)
    .where(and(inThread(key), lte(sessionThreadReplies.position, positionOf(key, through))))
}

/** A stale browser tab can never move another tab's receipt backward. */
export async function markThreadRead(
  key: ThreadKey, userId: string, through: string | { childId: string; count: number },
): Promise<boolean> {
  const reads = sessionThreadReads
  const viewer = sql<string>`${userId}`.as('viewer_id')
  const r = sessionThreadReplies
  const t = sessionThreads
  // Check the binding in the write. A delayed acknowledgment must not
  // mark a replacement agent's replies read, even after validation.
  const source = typeof through === 'string'
    ? db.select({
        agentSlug: r.agentSlug, sessionId: r.sessionId, discussionId: r.discussionId, userId: viewer,
        throughPosition: r.position, agentReadCount: sql<number>`0`.as('agent_read_count'),
      }).from(r).where(and(inThread(key), eq(r.id, through)))
    : db.select({
        agentSlug: t.agentSlug, sessionId: t.sessionId, discussionId: t.discussionId, userId: viewer,
        throughPosition: sql<number>`0`.as('through_position'),
        agentReadCount: sql<number>`${through.count}`.as('agent_read_count'),
      }).from(t).where(and(discussion(key), eq(t.childId, through.childId)))
  const result = await db.insert(reads).select(source).onConflictDoUpdate({
    target: [reads.agentSlug, reads.sessionId, reads.discussionId, reads.userId],
    set: {
      throughPosition: sql`max(${reads.throughPosition}, excluded.through_position)`,
      agentReadCount: sql`max(${reads.agentReadCount}, excluded.agent_read_count)`,
    },
  }).run()
  return changesOf(result) > 0
}

function replyRows(key: ThreadKey, before: string | undefined, limit: number, through?: string) {
  const end = through === undefined ? undefined : positionOf(key, through)
  const cursor = before === undefined ? undefined : positionOf(key, before)
  return db.select().from(sessionThreadReplies)
    .where(and(
      inThread(key),
      end ? lte(sessionThreadReplies.position, end) : undefined,
      cursor ? lt(sessionThreadReplies.position, cursor) : undefined,
      cursor && end ? sql`(${cursor}) <= (${end})` : undefined,
    )).orderBy(desc(sessionThreadReplies.position)).limit(limit)
}

/** The newest page, oldest first. Its first ID is the exclusive cursor for older replies. */
export async function threadReplyPage(
  key: ThreadKey, before?: string, limit = 50, options?: { viewerId?: string; through?: string },
) {
  const rows = await replyRows(key, before, limit + 1, options?.through).all()
  const hasOlder = rows.length > limit
  if (hasOlder) rows.pop()
  const replies = await withSenders(rows.reverse(), options?.viewerId)
  return { replies, before: hasOlder ? replies[0].id : null }
}

export async function recentlyDiscussedSessions(agentSlug: string, sessionIds: string[], cutoff: number) {
  const rows = await db.selectDistinct({ sessionId: sessionThreadReplies.sessionId }).from(sessionThreadReplies)
    .where(and(
      eq(sessionThreadReplies.agentSlug, agentSlug),
      inList(sessionThreadReplies.sessionId, sessionIds),
      gte(sessionThreadReplies.createdAt, new Date(cutoff)),
    )).all()
  return rows.map(row => row.sessionId)
}

async function withSenders(rows: (typeof sessionThreadReplies.$inferSelect)[], viewerId?: string): Promise<ThreadReply[]> {
  const profiles = await getUserSummaries(rows.flatMap(row => row.userId ? [row.userId] : []))
  return rows.map((row) => ({
    id: row.id,
    discussionId: row.discussionId,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    sender: row.importedAuthor
      ? { id: 'imported:' + row.id, name: row.importedAuthor }
      : row.userId ? person(profiles.get(row.userId)) : { id: 'local', name: 'You' },
    invokeAgent: row.invocationStatus !== null,
    followUp: row.deliveryUuid !== null,
    ...invocation(row, viewerId),
  }))
}

function discussion(key: ThreadKey) {
  return and(
    eq(sessionThreads.agentSlug, key.agentSlug),
    eq(sessionThreads.sessionId, key.sessionId),
    eq(sessionThreads.discussionId, key.discussionId),
  )
}

export async function getThread(key: ThreadKey) {
  const row = await db.select().from(sessionThreads).where(discussion(key)).get()
  if (!row) return null
  return {
    anchorMessageUuid: row.anchorMessageUuid,
    childId: row.childId,
    runtime: fromStoredRuntimeOptions(row),
  }
}

/** A concurrent first mention may have bound this discussion already. */
export async function bindThreadChild(key: ThreadKey, childId: string) {
  const result = await db.update(sessionThreads).set({ childId }).where(and(
    discussion(key), or(isNull(sessionThreads.childId), eq(sessionThreads.childId, childId)),
  )).run()
  return changesOf(result) > 0
}

/** A queued acceptance is still delivered. Only its author sees the handle. */
function invocation(row: typeof sessionThreadReplies.$inferSelect, viewerId?: string) {
  if (row.invocationStatus === 'reserving') return { invocationStatus: 'pending' as const }
  if (row.invocationStatus !== 'queued') return { invocationStatus: row.invocationStatus ?? undefined }
  return {
    invocationStatus: 'delivered' as const,
    queuedUuid: (row.userId ?? 'local') === viewerId ? row.deliveryUuid ?? undefined : undefined,
  }
}

export async function getThreadReply(key: ThreadKey, id: string) {
  const row = await db.select().from(sessionThreadReplies)
    .where(and(inThread(key), eq(sessionThreadReplies.id, id))).get()
  if (!row) return null
  const userId = row.userId ?? 'local'
  return { ...row, ...invocation(row, userId), userId, invokeAgent: row.invocationStatus !== null }
}

/** Only the first request lacks a follow-up UUID. A lost acknowledgement
 * must never let the next request allocate a competing runtime. */
export async function hasPendingJoin(key: ThreadKey) {
  const r = sessionThreadReplies
  return !!await db.select({ id: r.id }).from(r).where(and(
    inThread(key), inArray(r.invocationStatus, ['reserving', 'pending']), isNull(r.deliveryUuid),
  )).limit(1).get()
}

// An opening starts in SQL before there is a child. Exactly one transition
// can win. Missing metadata alone never authorizes another dispatch.
async function transitionReservation(key: ThreadKey, id: string, next: 'pending' | 'failed') {
  const r = sessionThreadReplies
  const result = await db.update(r).set({ invocationStatus: next }).where(and(
    inThread(key), eq(r.id, id), isNull(r.deliveryUuid), eq(r.invocationStatus, 'reserving'),
  )).run()
  return changesOf(result) > 0
}

export async function markThreadReserved(key: ThreadKey, id: string) {
  if (!await transitionReservation(key, id, 'pending')) throw new Error('Thread opening no longer owns the reservation')
}

export function failUnreservedJoin(key: ThreadKey, id: string) {
  return transitionReservation(key, id, 'failed')
}

/** Only a matching reservation still in its copy phase proves that even an
 * uncertain first invocation never reached the agent. Persist this before
 * removing that reservation. A follow-up has its own delivery UUID. */
export async function failInterruptedJoin(key: ThreadKey, id: string) {
  const r = sessionThreadReplies
  const result = await db.update(r).set({ invocationStatus: 'failed' }).where(and(
    inThread(key), eq(r.id, id), isNull(r.deliveryUuid), inArray(r.invocationStatus, ['reserving', 'pending', 'uncertain']),
  )).run()
  if (!changesOf(result)) throw new Error('Thread reservation no longer matches a pending join')
}

export async function finishThreadInvocation(key: ThreadKey, id: string, status: ThreadInvocationStatus, queuedUuid?: string) {
  if (status === 'pending') return
  const r = sessionThreadReplies
  await db.update(r).set({ invocationStatus: queuedUuid ? 'queued' : status }).where(and(
    inThread(key), eq(r.id, id),
    inArray(r.invocationStatus, status === 'delivered' ? ['reserving', 'pending', 'uncertain'] : ['reserving', 'pending']),
    queuedUuid ? eq(r.deliveryUuid, queuedUuid) : undefined,
  )).run()
}

/** Resolve ownership on the host. A queue UUID alone conveys no right to cancel. */
export async function findQueuedReply(agentSlug: string, sessionId: string, childId: string, uuid: string, userId: string) {
  const r = sessionThreadReplies
  const t = sessionThreads
  const row = await db.select({ discussionId: r.discussionId, status: r.invocationStatus }).from(r)
    .innerJoin(t, and(eq(t.agentSlug, r.agentSlug), eq(t.sessionId, r.sessionId), eq(t.discussionId, r.discussionId)))
    .where(and(
      eq(t.agentSlug, agentSlug), eq(t.sessionId, sessionId), eq(t.childId, childId),
      eq(r.deliveryUuid, uuid), userId === 'local' ? isNull(r.userId) : eq(r.userId, userId),
      inArray(r.invocationStatus, ['queued', 'cancelled']),
    )).get()
  return row ?? null
}

/** Pickup or Stop can beat the delivery acknowledgment. Persist either outcome
 * for this child only so paging the transcript cannot revive a Cancel button. */
export async function recordThreadCommand(agentSlug: string, childId: string, uuid: string, state: 'started' | 'discarded') {
  const r = sessionThreadReplies
  const t = sessionThreads
  const started = state === 'started'
  return db.update(r).set({ invocationStatus: started ? 'delivered' : 'cancelled' }).where(and(
    eq(r.agentSlug, agentSlug), eq(r.deliveryUuid, uuid),
    started ? inArray(r.invocationStatus, ['pending', 'uncertain', 'queued'])
      : inArray(r.invocationStatus, ['pending', 'uncertain', 'queued', 'delivered']),
    exists(db.select({ id: t.discussionId }).from(t).where(and(
      eq(t.agentSlug, agentSlug), eq(t.childId, childId),
      eq(t.sessionId, r.sessionId), eq(t.discussionId, r.discussionId),
    ))),
  )).returning({ sessionId: r.sessionId, discussionId: r.discussionId, userId: r.userId }).get()
}

export async function settleQueuedReply(key: ThreadKey, uuid: string, cancelled: boolean) {
  const r = sessionThreadReplies
  await db.update(r).set({ invocationStatus: cancelled ? 'cancelled' : 'delivered' }).where(and(
    inThread(key), eq(r.deliveryUuid, uuid), eq(r.invocationStatus, 'queued'),
  )).run()
}

/**
 * Opening a discussion and claiming the first delivery are one atomic write.
 * Replaying a reply can only claim an invocation the runtime definitely rejected.
 */
export async function addThreadReply(params: ThreadKey & {
  userId: string
  text: string
  taggedUserIds: readonly string[]
  requestId: string
  recoverRequest?: boolean
  anchorMessageUuid: string
  runtime?: RuntimeOptions
  invokeAgent?: boolean
  followUp?: boolean
}) {
  const { requestId: id, anchorMessageUuid } = params
  const createdAt = new Date()
  const key = { agentSlug: params.agentSlug, sessionId: params.sessionId, discussionId: params.discussionId }
  const invocationStatus: ThreadInvocationStatus | undefined = params.invokeAgent ? 'pending' : undefined
  const deliveryUuid = params.invokeAgent && params.followUp ? crypto.randomUUID() : null
  const claim = invocationStatus && !deliveryUuid ? 'reserving' : invocationStatus
  // The session's metadata can still name a connection that was deleted or
  // came from another install. Look it up inside the insert, so the thread
  // starts where a later deletion would leave it (no connection, the rest
  // kept) and no deletion can land between a check and the write.
  const connectionId = params.runtime?.llmProviderId
  const llmProviderId = connectionId
    ? sql<string | null>`(${db.select({ id: llmConnections.id }).from(llmConnections).where(eq(llmConnections.id, connectionId))})`
    : connectionId
  const [, result] = await batch([
    insertWhere(sessionThreads, {
      ...key, ...params.runtime, llmProviderId, anchorMessageUuid, createdAt,
      taggedUserIds: JSON.stringify(sessionThreadTaggedSchema.parse([...new Set(params.taggedUserIds)])),
    }, notExists(db.select({ id: sessionThreadReplies.id }).from(sessionThreadReplies).where(and(
      eq(sessionThreadReplies.agentSlug, key.agentSlug), eq(sessionThreadReplies.id, id),
    ))))
      .onConflictDoNothing(),
    insertWhere(sessionThreadReplies, {
      id, ...key, userId: params.userId === 'local' ? null : params.userId, text: params.text, invocationStatus: claim, deliveryUuid, createdAt,
    }, exists(db.select({ id: sessionThreads.discussionId }).from(sessionThreads).where(and(
      discussion(key),
      eq(sessionThreads.anchorMessageUuid, anchorMessageUuid),
    )))).onConflictDoNothing(),
  ])
  if (changesOf(result)) return { id, createdAt, replayed: false, invoke: !!params.invokeAgent, invocationStatus }

  const previous = await getThreadReply(key, id)
  if (!previous || previous.importedAuthor || previous.userId !== params.userId || (!params.recoverRequest && previous.text !== params.text)) {
    throw new ThreadReplyConflict()
  }
  // A teammate may have brought the agent in since this reply was saved.
  // Replays always retain the original decision, including human-only sends.
  // A retry can recover its author's receipt, never replace the original
  // text or authorize another execution with different names or upload paths.
  if (previous.invocationStatus === 'failed' && params.invokeAgent && !params.recoverRequest) {
    const retry = await db.update(sessionThreadReplies).set({ invocationStatus: claim, deliveryUuid }).where(and(
      inThread(key), eq(sessionThreadReplies.id, id), eq(sessionThreadReplies.invocationStatus, 'failed'),
    )).run()
    if (changesOf(retry)) return { id, createdAt: previous.createdAt, replayed: true, invoke: true, invocationStatus }
  }
  const current = previous.invocationStatus === 'failed' ? await getThreadReply(key, id) : previous
  return { id, createdAt: previous.createdAt, replayed: true, invoke: false, invocationStatus: current?.invocationStatus, queuedUuid: current?.queuedUuid }
}

/** The author, tagged members and earlier repliers who can still open this
 * agent. A read racing background delivery may already cover this reply. */
export async function listThreadParticipants(
  key: ThreadKey, author: string | null, replyId: string, senderId: string, mentioned: readonly string[] = [],
) {
  const thread = await db.select({ taggedUserIds: sessionThreads.taggedUserIds }).from(sessionThreads)
    .where(discussion(key)).get()
  if (!thread) return []
  const position = positionOf(key, replyId)
  const previousAuthors = db.select({ id: sessionThreadReplies.userId }).from(sessionThreadReplies)
    .where(and(inThread(key), lt(sessionThreadReplies.position, position)))
  const reads = sessionThreadReads
  const rows = await db.select({ id: agentAcl.userId }).from(agentAcl).where(and(
    eq(agentAcl.agentSlug, key.agentSlug),
    ne(agentAcl.userId, senderId),
    or(inList(agentAcl.userId, [...(author ? [author] : []), ...readTagged(thread.taggedUserIds), ...mentioned]), inArray(agentAcl.userId, previousAuthors)),
    notExists(db.select({ position: reads.throughPosition }).from(reads).where(and(
      eq(reads.agentSlug, key.agentSlug), eq(reads.sessionId, key.sessionId),
      eq(reads.discussionId, key.discussionId), eq(reads.userId, agentAcl.userId),
      gte(reads.throughPosition, position),
    ))),
  )).all()
  return rows.map(row => row.id)
}

/** Remove the threads of deleted sessions: nothing could open them again. */
export async function deleteSessionThreads(agentSlug: string, sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return
  const detached = and(eq(sessionThreads.agentSlug, agentSlug), inList(sessionThreads.childId, sessionIds))
  const reads = sessionThreadReads
  await batch([
    // Reset just the child cursor before detaching. The human discussion survives.
    db.update(reads).set({ agentReadCount: 0 }).where(and(
      eq(reads.agentSlug, agentSlug),
      exists(db.select({ id: sessionThreads.childId }).from(sessionThreads).where(and(
        detached, eq(sessionThreads.sessionId, reads.sessionId), eq(sessionThreads.discussionId, reads.discussionId),
      ))),
    )),
    db.update(sessionThreads).set({ childId: null }).where(detached),
    db.delete(sessionThreadReads).where(and(eq(sessionThreadReads.agentSlug, agentSlug), inList(sessionThreadReads.sessionId, sessionIds))),
    db.delete(sessionThreadReplies).where(and(eq(sessionThreadReplies.agentSlug, agentSlug), inList(sessionThreadReplies.sessionId, sessionIds))),
    db.delete(sessionThreads).where(and(eq(sessionThreads.agentSlug, agentSlug), inList(sessionThreads.sessionId, sessionIds))),
  ])
}

/** The statements that remove an agent's threads, for its cleanup batch. */
export function deleteAgentThreadsStatements(agentSlug: string) {
  return [
    db.delete(sessionThreadReads).where(eq(sessionThreadReads.agentSlug, agentSlug)),
    db.delete(sessionThreadReplies).where(eq(sessionThreadReplies.agentSlug, agentSlug)),
    db.delete(sessionThreads).where(eq(sessionThreads.agentSlug, agentSlug)),
  ] as const
}
