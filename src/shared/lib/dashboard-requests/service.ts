/**
 * Work pinned to an element of a dashboard (`dashboard_requests`): a Viewer's
 * request for a change, the place a comment pointed, and the agent's mark on
 * what it changed. Every state change is one conditional statement whose
 * change count is the answer, so two people deciding the same request at once
 * cannot both win (see AGENTS.md on `db.transaction(`).
 *
 * A row is "at work" (`approved`) from the moment its session exists until the
 * session is no longer active. Two things close it, both through
 * {@link closeDashboardWork}: the host seeing the turn end, and a dashboard
 * reading its list, which catches a turn whose end the host never saw (a
 * restart) or that ended before the row was written (a comment's quick turn).
 */
import { and, desc, eq, gt, isNotNull, isNull, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { z } from 'zod'
import { db } from '@shared/lib/db'
import { changesOf, insertWhere } from '@shared/lib/db/batch'
import { inList } from '@shared/lib/db/bound-parameters'
import { dashboardRequests, dashboardWorkSeen, type DashboardRequestRow } from '@shared/lib/db/schema'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { getUserSummaries } from '@shared/lib/services/user-profile-service'
import {
  DASHBOARD_REQUESTS_CHANGED_EVENT,
  DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS,
  DASHBOARD_REQUEST_VISIBLE_AFTER_CLOSE_MS,
  DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON,
  dashboardChangeMarkSchema,
  dashboardRequestAnchorSchema,
  type DashboardChangeMark,
  type DashboardRequestAnchor,
  type DashboardRequestView,
} from './schema'

/**
 * A row's JSON, validated as it is read. A value that no longer parses (a row
 * from a newer version, or damage) reads as null, so that row draws nothing
 * and the rest of the dashboard's list still loads; it is reported, never thrown.
 */
function readStored<T>(schema: z.ZodType<T>, text: string | null, column: 'anchor' | 'changed', agentSlug: string): T | null {
  if (!text) return null
  try {
    return schema.parse(JSON.parse(text))
  } catch (error) {
    captureException(error, { tags: { service: 'dashboard-requests', operation: `read-${column}` }, extra: { agentId: agentSlug }, level: 'warning' })
    return null
  }
}

/** Where a stored request points. */
export function anchorOfDashboardRequest(row: Pick<DashboardRequestRow, 'anchor' | 'agentSlug'>): DashboardRequestAnchor | null {
  return readStored(dashboardRequestAnchorSchema, row.anchor, 'anchor', row.agentSlug)
}

/** One dashboard of one agent: every operation here is confined to it. */
export interface DashboardRef {
  agentSlug: string
  dashboardSlug: string
}

function onDashboard({ agentSlug, dashboardSlug }: DashboardRef): SQL {
  return and(eq(dashboardRequests.agentSlug, agentSlug), eq(dashboardRequests.dashboardSlug, dashboardSlug))!
}

/** Tell open dashboards to read their requests again. A hint: nothing depends on it arriving. */
export function publishDashboardRequestsChanged({ agentSlug, dashboardSlug }: DashboardRef): void {
  globalFeed.publish({ type: DASHBOARD_REQUESTS_CHANGED_EVENT, agentSlug, dashboardSlug })
}

/**
 * A Viewer's request: stored and waiting. Nothing reaches the agent. Null when
 * the person already has {@link DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON}
 * waiting on this agent; the count and the insert are one statement, so
 * requests sent at once cannot pass the limit together.
 */
export async function raiseDashboardRequest(params: DashboardRef & {
  requesterUserId: string
  anchor: DashboardRequestAnchor
  body: string
  now?: number
}): Promise<string | null> {
  const id = crypto.randomUUID()
  const waiting = db.select({ count: sql<number>`count(*)` }).from(dashboardRequests).where(and(
    eq(dashboardRequests.agentSlug, params.agentSlug),
    eq(dashboardRequests.requesterUserId, params.requesterUserId),
    eq(dashboardRequests.kind, 'request'),
    eq(dashboardRequests.status, 'pending'),
  ))
  const result = await insertWhere(dashboardRequests, {
    id,
    agentSlug: params.agentSlug,
    dashboardSlug: params.dashboardSlug,
    kind: 'request',
    requesterUserId: params.requesterUserId,
    body: params.body,
    anchor: JSON.stringify(dashboardRequestAnchorSchema.parse(params.anchor)),
    status: 'pending',
    createdAt: new Date(params.now ?? Date.now()),
  }, sql`(${waiting}) < ${DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON}`).run()
  return changesOf(result) === 1 ? id : null
}

/**
 * Where a comment pointed, for the session it started. False when the session
 * already has a row (a retry of the same write): the first one stands.
 */
export async function recordDashboardComment(params: DashboardRef & {
  userId: string
  anchor: DashboardRequestAnchor
  sessionId: string
  now?: number
}): Promise<boolean> {
  const now = new Date(params.now ?? Date.now())
  const result = await db.insert(dashboardRequests).values({
    id: crypto.randomUUID(),
    agentSlug: params.agentSlug,
    dashboardSlug: params.dashboardSlug,
    kind: 'comment',
    requesterUserId: params.userId,
    anchor: JSON.stringify(dashboardRequestAnchorSchema.parse(params.anchor)),
    status: 'approved',
    decidedByUserId: params.userId,
    decidedAt: now,
    sessionId: params.sessionId,
    createdAt: now,
  }).onConflictDoNothing({ target: [dashboardRequests.agentSlug, dashboardRequests.sessionId] }).run()
  return changesOf(result) === 1
}

export async function getDashboardRequest(ref: DashboardRef, requestId: string): Promise<DashboardRequestRow | undefined> {
  return db.select().from(dashboardRequests).where(and(onDashboard(ref), eq(dashboardRequests.id, requestId))).get()
}

/** The one statement every decision is: it changes the request only while it still waits. */
async function decidePending(ref: DashboardRef, requestId: string, set: Partial<DashboardRequestRow>, extra?: SQL): Promise<boolean> {
  const result = await db.update(dashboardRequests).set(set).where(and(
    onDashboard(ref),
    eq(dashboardRequests.id, requestId),
    eq(dashboardRequests.kind, 'request'),
    eq(dashboardRequests.status, 'pending'),
    extra,
  )).run()
  return changesOf(result) === 1
}

/**
 * Approve a waiting request. True for exactly one caller, who then starts the
 * session and hands it to {@link attachSessionToApprovedRequest}; everyone
 * else (a second approval, a decline that came first, a withdrawal) gets false.
 */
export async function approveDashboardRequest(ref: DashboardRef, requestId: string, userId: string, now = Date.now()): Promise<boolean> {
  return decidePending(ref, requestId, { status: 'approved', decidedByUserId: userId, decidedAt: new Date(now) })
}

export async function declineDashboardRequest(ref: DashboardRef, requestId: string, userId: string, reason: string | undefined, now = Date.now()): Promise<boolean> {
  const at = new Date(now)
  return decidePending(ref, requestId, { status: 'declined', decidedByUserId: userId, decidedAt: at, declineReason: reason || null, closedAt: at })
}

/** Only the person who raised it, and only while it waits. */
export async function withdrawDashboardRequest(ref: DashboardRef, requestId: string, userId: string, now = Date.now()): Promise<boolean> {
  return decidePending(ref, requestId, { status: 'withdrawn', closedAt: new Date(now) }, eq(dashboardRequests.requesterUserId, userId))
}

/** The session the approver's decision started. */
export async function attachSessionToApprovedRequest(ref: DashboardRef, requestId: string, sessionId: string): Promise<void> {
  await db.update(dashboardRequests).set({ sessionId }).where(and(
    onDashboard(ref),
    eq(dashboardRequests.id, requestId),
    eq(dashboardRequests.status, 'approved'),
    isNull(dashboardRequests.sessionId),
  )).run()
}

/**
 * The approval's session could not be started: the request waits again, so the
 * Owner can approve it once more. Only an approval that never got a session.
 */
export async function returnApprovedRequestToPending(ref: DashboardRef, requestId: string): Promise<void> {
  await db.update(dashboardRequests).set({ status: 'pending', decidedByUserId: null, decidedAt: null }).where(and(
    onDashboard(ref),
    eq(dashboardRequests.id, requestId),
    eq(dashboardRequests.status, 'approved'),
    isNull(dashboardRequests.sessionId),
  )).run()
}

/**
 * An approval that never got its session, on this dashboard, older than
 * {@link DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS}: the request waits again.
 * The approving request itself returns one that failed while it could still
 * answer ({@link returnApprovedRequestToPending}); this catches the ones it
 * could not, when the dashboard is next read. True when any row changed.
 */
export async function returnStalledApprovalsToPending(ref: DashboardRef, now = Date.now()): Promise<boolean> {
  const result = await db.update(dashboardRequests).set({ status: 'pending', decidedByUserId: null, decidedAt: null }).where(and(
    onDashboard(ref),
    eq(dashboardRequests.kind, 'request'),
    eq(dashboardRequests.status, 'approved'),
    isNull(dashboardRequests.sessionId),
    lt(dashboardRequests.decidedAt, new Date(now - DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS)),
  )).run()
  return changesOf(result) > 0
}

/** A row whose work just ended, for the hint and for telling the person who asked. */
export interface ClosedDashboardWork {
  id: string
  dashboardSlug: string
  kind: DashboardRequestRow['kind']
  requesterUserId: string | null
  sessionId: string | null
  /** The agent marked a change on this row: the only sign the host has that something on the page changed. */
  marked: boolean
}

/**
 * Close the agent's rows whose session is no longer at work: `ended` names the
 * session whose turn just ended, `stillActive` lists the sessions that are
 * active now and closes every other one. An approval still waiting for its
 * session (no `session_id` yet) is never closed here.
 */
export async function closeDashboardWork(
  agentSlug: string,
  which: { ended: string } | { stillActive: readonly string[]; dashboardSlug: string },
  now = Date.now(),
): Promise<ClosedDashboardWork[]> {
  const sessions = 'ended' in which
    ? eq(dashboardRequests.sessionId, which.ended)
    : and(
        eq(dashboardRequests.dashboardSlug, which.dashboardSlug),
        isNotNull(dashboardRequests.sessionId),
        which.stillActive.length > 0 ? notInArray(dashboardRequests.sessionId, [...which.stillActive]) : undefined,
      )
  const closed = await db.update(dashboardRequests)
    .set({ status: 'done', closedAt: new Date(now) })
    .where(and(eq(dashboardRequests.agentSlug, agentSlug), eq(dashboardRequests.status, 'approved'), sessions))
    .returning({
      id: dashboardRequests.id,
      dashboardSlug: dashboardRequests.dashboardSlug,
      kind: dashboardRequests.kind,
      requesterUserId: dashboardRequests.requesterUserId,
      sessionId: dashboardRequests.sessionId,
      changed: dashboardRequests.changed,
    })
  return closed.map(({ changed, ...row }) => ({ ...row, marked: changed !== null }))
}

/**
 * Someone no longer has a role on the agent: what they asked for and nobody
 * has decided is withdrawn, so an Owner is not left approving a request for a
 * person who can no longer see the dashboard. Work already approved goes on.
 */
export async function withdrawRequestsOfFormerMember(agentSlug: string, userId: string, now = Date.now()): Promise<void> {
  const withdrawn = await db.update(dashboardRequests)
    .set({ status: 'withdrawn', closedAt: new Date(now) })
    .where(and(
      eq(dashboardRequests.agentSlug, agentSlug),
      eq(dashboardRequests.requesterUserId, userId),
      eq(dashboardRequests.kind, 'request'),
      eq(dashboardRequests.status, 'pending'),
    ))
    .returning({ dashboardSlug: dashboardRequests.dashboardSlug })
  for (const dashboardSlug of new Set(withdrawn.map((row) => row.dashboardSlug))) publishDashboardRequestsChanged({ agentSlug, dashboardSlug })
}

/**
 * The agent's mark on what it changed, on the row of the session that called
 * the tool. A session with no row (work started from chat) gets one. The mark
 * also says the session is at work again, so a row closed by an earlier turn
 * reopens until this turn ends.
 *
 * A row that began as a mark follows the agent: marking another dashboard
 * moves it there, so a wrong slug on the first call is put right by the next.
 * A comment or request was made on a dashboard and stays on it: false when the
 * session's row is one of those and on another dashboard.
 */
export async function markDashboardChange(params: DashboardRef & { sessionId: string; selector: string; note: string; now?: number }): Promise<boolean> {
  const now = params.now ?? Date.now()
  const changed = JSON.stringify(dashboardChangeMarkSchema.parse({ selector: params.selector, note: params.note, at: now } satisfies DashboardChangeMark))
  // Where the session's row is now, to tell that dashboard if the mark leaves
  // it. Only for the hint: the statement below decides on its own.
  const before = await db.select({ dashboardSlug: dashboardRequests.dashboardSlug }).from(dashboardRequests)
    .where(and(eq(dashboardRequests.agentSlug, params.agentSlug), eq(dashboardRequests.sessionId, params.sessionId))).get()
  const result = await db.insert(dashboardRequests).values({
    id: crypto.randomUUID(),
    agentSlug: params.agentSlug,
    dashboardSlug: params.dashboardSlug,
    kind: 'mark',
    status: 'approved',
    sessionId: params.sessionId,
    changed,
    createdAt: new Date(now),
  }).onConflictDoUpdate({
    target: [dashboardRequests.agentSlug, dashboardRequests.sessionId],
    set: { dashboardSlug: params.dashboardSlug, changed, status: 'approved', closedAt: null },
    setWhere: or(eq(dashboardRequests.dashboardSlug, params.dashboardSlug), eq(dashboardRequests.kind, 'mark')),
  }).run()
  const taken = changesOf(result) === 1
  if (taken && before && before.dashboardSlug !== params.dashboardSlug) {
    publishDashboardRequestsChanged({ agentSlug: params.agentSlug, dashboardSlug: before.dashboardSlug })
  }
  return taken
}

/**
 * What a dashboard shows `viewer`: rows that are open or closed under 24 hours
 * ago, newest first. A withdrawn request is gone for everyone. A declined one
 * is between the two people: only its requester and whoever can decide see it.
 */
export async function listDashboardRequests(ref: DashboardRef, viewer: { userId: string; canDecide: boolean }, now = Date.now()): Promise<DashboardRequestView[]> {
  const rows = await db.select().from(dashboardRequests).where(and(
    onDashboard(ref),
    ne(dashboardRequests.status, 'withdrawn'),
    or(isNull(dashboardRequests.closedAt), gt(dashboardRequests.closedAt, new Date(now - DASHBOARD_REQUEST_VISIBLE_AFTER_CLOSE_MS))),
    viewer.canDecide ? undefined : or(ne(dashboardRequests.status, 'declined'), eq(dashboardRequests.requesterUserId, viewer.userId)),
  )).orderBy(desc(dashboardRequests.createdAt)).all()

  const people = await getUserSummaries(rows.flatMap((row) => [row.requesterUserId, row.decidedByUserId]).filter((id): id is string => !!id))
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    anchor: anchorOfDashboardRequest(row),
    body: row.body,
    requester: (row.requesterUserId && people.get(row.requesterUserId)) || null,
    mine: row.requesterUserId === viewer.userId,
    decidedBy: (row.decidedByUserId && people.get(row.decidedByUserId)) || null,
    declineReason: row.declineReason,
    sessionId: row.sessionId,
    changed: readStored(dashboardChangeMarkSchema, row.changed, 'changed', row.agentSlug),
    createdAt: row.createdAt.getTime(),
    closedAt: row.closedAt?.getTime() ?? null,
  }))
}

/**
 * A deleted dashboard takes its rows with it: nobody could decide or withdraw
 * a request on it, it would still count toward its requester's limit, and a
 * new dashboard with the same slug would start with the old one's pins.
 */
export async function deleteDashboardRequestsOfDashboard(ref: DashboardRef): Promise<void> {
  await db.delete(dashboardRequests).where(onDashboard(ref)).run()
  await db.delete(dashboardWorkSeen).where(and(eq(dashboardWorkSeen.agentSlug, ref.agentSlug), eq(dashboardWorkSeen.dashboardSlug, ref.dashboardSlug))).run()
  publishDashboardRequestsChanged(ref)
}

function seenBy(ref: DashboardRef, userId: string): SQL {
  return and(eq(dashboardWorkSeen.agentSlug, ref.agentSlug), eq(dashboardWorkSeen.dashboardSlug, ref.dashboardSlug), eq(dashboardWorkSeen.userId, userId))!
}

/** How far this person has been shown the dashboard's finished work (epoch ms); 0 when they have seen none. */
export async function dashboardWorkSeenThrough(ref: DashboardRef, userId: string): Promise<number> {
  const row = await db.select({ seenThrough: dashboardWorkSeen.seenThrough }).from(dashboardWorkSeen).where(seenBy(ref, userId)).get()
  return row?.seenThrough.getTime() ?? 0
}

/**
 * This person has been shown the finished work that ended at or before
 * `through`. It only moves forward (two devices reporting at once keep the
 * later), and never past now: a client cannot hide work that has not ended yet.
 */
export async function markDashboardWorkSeen(ref: DashboardRef, userId: string, through: number, now = Date.now()): Promise<void> {
  const seenThrough = new Date(Math.min(through, now))
  await db.insert(dashboardWorkSeen).values({ ...ref, userId, seenThrough }).onConflictDoUpdate({
    target: [dashboardWorkSeen.agentSlug, dashboardWorkSeen.dashboardSlug, dashboardWorkSeen.userId],
    set: { seenThrough },
    setWhere: lt(dashboardWorkSeen.seenThrough, seenThrough),
  }).run()
}

/** A deleted session takes its row with it: nothing could open the work it points at. */
export async function deleteDashboardRequestsBySessionIds(agentSlug: string, sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return
  const removed = await db.delete(dashboardRequests)
    .where(and(eq(dashboardRequests.agentSlug, agentSlug), inList(dashboardRequests.sessionId, sessionIds)))
    .returning({ dashboardSlug: dashboardRequests.dashboardSlug })
  for (const dashboardSlug of new Set(removed.map((row) => row.dashboardSlug))) publishDashboardRequestsChanged({ agentSlug, dashboardSlug })
}

