/**
 * Work pinned to an element of a dashboard (`dashboard_work`): the place a
 * comment pointed and the agent's mark on what it changed. Every state change
 * is one statement.
 *
 * A row is "at work" (`approved`) from the moment its session exists until the
 * session is no longer active. Two things close it, both through
 * {@link closeDashboardWork}: the host seeing the turn end, and a dashboard
 * reading its list, which catches a turn whose end the host never saw (a
 * restart, or a turn that ended before its row was written).
 */
import { and, desc, eq, gt, isNull, lt, not, or, type SQL } from 'drizzle-orm'
import type { z } from 'zod'
import { db } from '@shared/lib/db'
import { changesOf } from '@shared/lib/db/batch'
import { inList } from '@shared/lib/db/bound-parameters'
import { dashboardWork, dashboardWorkSeen } from '@shared/lib/db/schema'
import { captureException } from '@shared/lib/error-reporting'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import {
  DASHBOARD_WORK_CHANGED_EVENT,
  DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS,
  dashboardChangeMarkSchema,
  dashboardAnchorSchema,
  type DashboardChangeMark,
  type DashboardAnchor,
  type DashboardWorkView,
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
    captureException(error, { tags: { service: 'dashboard-work', operation: `read-${column}` }, extra: { agentId: agentSlug }, level: 'warning' })
    return null
  }
}

/** One dashboard of one agent: every operation here is confined to it. */
export interface DashboardRef {
  agentSlug: string
  dashboardSlug: string
}

function onDashboard({ agentSlug, dashboardSlug }: DashboardRef): SQL {
  return and(eq(dashboardWork.agentSlug, agentSlug), eq(dashboardWork.dashboardSlug, dashboardSlug))!
}

/** Tell open dashboards to read their list again. A hint: nothing depends on it arriving. */
export function publishDashboardWorkChanged({ agentSlug, dashboardSlug }: DashboardRef): void {
  globalFeed.publish({ type: DASHBOARD_WORK_CHANGED_EVENT, agentSlug, dashboardSlug })
}

/**
 * Where a comment pointed, for the session it started. False when the session
 * already has a row on this dashboard (a retry of the same write): the first
 * one stands.
 */
export async function recordDashboardComment(params: DashboardRef & {
  userId: string
  anchor: DashboardAnchor
  sessionId: string
  now?: number
}): Promise<boolean> {
  const now = new Date(params.now ?? Date.now())
  const result = await db.insert(dashboardWork).values({
    id: crypto.randomUUID(),
    agentSlug: params.agentSlug,
    dashboardSlug: params.dashboardSlug,
    kind: 'comment',
    requesterUserId: params.userId,
    anchor: JSON.stringify(dashboardAnchorSchema.parse(params.anchor)),
    status: 'approved',
    sessionId: params.sessionId,
    createdAt: now,
  }).onConflictDoNothing({ target: [dashboardWork.agentSlug, dashboardWork.sessionId, dashboardWork.dashboardSlug] }).run()
  return changesOf(result) === 1
}

/** A row whose work just ended, for the hint. */
export interface ClosedDashboardWork {
  dashboardSlug: string
  sessionId: string | null
}

/**
 * Close the agent's rows whose session is no longer at work: `ended` names the
 * session whose turn just ended, `stillActive` lists the sessions that are
 * active now and closes every other one.
 */
export async function closeDashboardWork(
  agentSlug: string,
  which: { ended: string } | { stillActive: readonly string[]; dashboardSlug: string },
  now = Date.now(),
): Promise<ClosedDashboardWork[]> {
  const sessions = 'ended' in which
    ? eq(dashboardWork.sessionId, which.ended)
    : and(
        eq(dashboardWork.dashboardSlug, which.dashboardSlug),
        which.stillActive.length > 0 ? not(inList(dashboardWork.sessionId, which.stillActive)) : undefined,
      )
  return db.update(dashboardWork)
    .set({ status: 'done', closedAt: new Date(now) })
    .where(and(eq(dashboardWork.agentSlug, agentSlug), eq(dashboardWork.status, 'approved'), sessions))
    .returning({
      dashboardSlug: dashboardWork.dashboardSlug,
      sessionId: dashboardWork.sessionId,
    })
}

/**
 * The agent's mark on what it changed, on the row its session has on this
 * dashboard. A session with none there (work started from chat, or a second
 * dashboard changed in the same conversation) gets one. The mark also says the
 * session is at work again, so a row closed by an earlier turn reopens until
 * this turn ends.
 */
export async function markDashboardChange(params: DashboardRef & { sessionId: string; selector: string; note: string; now?: number }): Promise<void> {
  const now = params.now ?? Date.now()
  const changed = JSON.stringify(dashboardChangeMarkSchema.parse({ selector: params.selector, note: params.note, at: now } satisfies DashboardChangeMark))
  await db.insert(dashboardWork).values({
    id: crypto.randomUUID(),
    agentSlug: params.agentSlug,
    dashboardSlug: params.dashboardSlug,
    kind: 'mark',
    status: 'approved',
    sessionId: params.sessionId,
    changed,
    createdAt: new Date(now),
  }).onConflictDoUpdate({
    target: [dashboardWork.agentSlug, dashboardWork.sessionId, dashboardWork.dashboardSlug],
    set: { changed, status: 'approved', closedAt: null },
  }).run()
}

/** What a dashboard's list holds: rows that are open or closed under 24 hours ago, newest first. */
export async function listDashboardWork(ref: DashboardRef, now = Date.now()): Promise<DashboardWorkView[]> {
  const rows = await db.select().from(dashboardWork).where(and(
    onDashboard(ref),
    or(isNull(dashboardWork.closedAt), gt(dashboardWork.closedAt, new Date(now - DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS))),
  )).orderBy(desc(dashboardWork.createdAt)).all()

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    anchor: readStored(dashboardAnchorSchema, row.anchor, 'anchor', row.agentSlug),
    sessionId: row.sessionId,
    changed: readStored(dashboardChangeMarkSchema, row.changed, 'changed', row.agentSlug),
    createdAt: row.createdAt.getTime(),
    closedAt: row.closedAt?.getTime() ?? null,
  }))
}

/** A deleted dashboard takes its rows with it: a new dashboard with the same slug must not start with the old one's marks. */
export async function deleteDashboardWorkOfDashboard(ref: DashboardRef): Promise<void> {
  await db.delete(dashboardWork).where(onDashboard(ref)).run()
  await db.delete(dashboardWorkSeen).where(and(eq(dashboardWorkSeen.agentSlug, ref.agentSlug), eq(dashboardWorkSeen.dashboardSlug, ref.dashboardSlug))).run()
  publishDashboardWorkChanged(ref)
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

/** A deleted session takes its rows with it: nothing could open the work they point at. */
export async function deleteDashboardWorkBySessionIds(agentSlug: string, sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return
  const removed = await db.delete(dashboardWork)
    .where(and(eq(dashboardWork.agentSlug, agentSlug), inList(dashboardWork.sessionId, sessionIds)))
    .returning({ dashboardSlug: dashboardWork.dashboardSlug })
  for (const dashboardSlug of new Set(removed.map((row) => row.dashboardSlug))) publishDashboardWorkChanged({ agentSlug, dashboardSlug })
}
