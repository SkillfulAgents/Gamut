/**
 * A Viewer's request for a change on a dashboard: rows of `dashboard_work` of
 * kind `request`, from waiting to decided. Every decision is one conditional
 * statement whose change count is the answer, so two people deciding the same
 * request at once cannot both win (see AGENTS.md on `db.transaction(`).
 */
import { and, eq, isNull, lt, sql, type SQL } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { changesOf, insertWhere } from '@shared/lib/db/batch'
import { dashboardWork, type DashboardWorkRow } from '@shared/lib/db/schema'
import { DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS, DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON } from './request-schema'
import { dashboardAnchorSchema, type DashboardAnchor } from './schema'
import { onDashboard, publishDashboardWorkChanged, type DashboardRef } from './service'

/**
 * A Viewer's request: stored and waiting. Nothing reaches the agent. Null when
 * the person already has {@link DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON}
 * waiting on this agent; the count and the insert are one statement, so
 * requests sent at once cannot pass the limit together.
 */
export async function raiseDashboardRequest(params: DashboardRef & {
  requesterUserId: string
  anchor: DashboardAnchor
  body: string
  now?: number
}): Promise<string | null> {
  const id = crypto.randomUUID()
  const waiting = db.select({ count: sql<number>`count(*)` }).from(dashboardWork).where(and(
    eq(dashboardWork.agentSlug, params.agentSlug),
    eq(dashboardWork.requesterUserId, params.requesterUserId),
    eq(dashboardWork.kind, 'request'),
    eq(dashboardWork.status, 'pending'),
  ))
  const result = await insertWhere(dashboardWork, {
    id,
    agentSlug: params.agentSlug,
    dashboardSlug: params.dashboardSlug,
    kind: 'request',
    requesterUserId: params.requesterUserId,
    body: params.body,
    anchor: JSON.stringify(dashboardAnchorSchema.parse(params.anchor)),
    status: 'pending',
    createdAt: new Date(params.now ?? Date.now()),
  }, sql`(${waiting}) < ${DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON}`).run()
  return changesOf(result) === 1 ? id : null
}

export async function getDashboardRequest(ref: DashboardRef, requestId: string): Promise<DashboardWorkRow | undefined> {
  return db.select().from(dashboardWork).where(and(onDashboard(ref), eq(dashboardWork.id, requestId))).get()
}

/** The one statement every decision is: it changes the request only while it still waits. */
async function decidePending(ref: DashboardRef, requestId: string, set: Partial<DashboardWorkRow>, extra?: SQL): Promise<boolean> {
  const result = await db.update(dashboardWork).set(set).where(and(
    onDashboard(ref),
    eq(dashboardWork.id, requestId),
    eq(dashboardWork.kind, 'request'),
    eq(dashboardWork.status, 'pending'),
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
  return decidePending(ref, requestId, { status: 'withdrawn', closedAt: new Date(now) }, eq(dashboardWork.requesterUserId, userId))
}

/** The session the approver's decision started. */
export async function attachSessionToApprovedRequest(ref: DashboardRef, requestId: string, sessionId: string): Promise<void> {
  await db.update(dashboardWork).set({ sessionId }).where(and(
    onDashboard(ref),
    eq(dashboardWork.id, requestId),
    eq(dashboardWork.status, 'approved'),
    isNull(dashboardWork.sessionId),
  )).run()
}

/**
 * An approval that never got a session waits again, as if nobody had decided
 * it. `which` says which approvals; one that has its session is never touched.
 * True when any row changed.
 */
async function returnSessionlessApprovalsToPending(ref: DashboardRef, which: SQL): Promise<boolean> {
  const result = await db.update(dashboardWork).set({ status: 'pending', decidedByUserId: null, decidedAt: null }).where(and(
    onDashboard(ref),
    eq(dashboardWork.kind, 'request'),
    eq(dashboardWork.status, 'approved'),
    isNull(dashboardWork.sessionId),
    which,
  )).run()
  return changesOf(result) > 0
}

/**
 * The approval's session could not be started: the request waits again, so the
 * Owner can approve it once more.
 */
export async function returnApprovedRequestToPending(ref: DashboardRef, requestId: string): Promise<void> {
  await returnSessionlessApprovalsToPending(ref, eq(dashboardWork.id, requestId))
}

/**
 * An approval that never got its session, on this dashboard, older than
 * {@link DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS}: the request waits again.
 * The approving request itself returns one that failed while it could still
 * answer ({@link returnApprovedRequestToPending}); this catches the ones it
 * could not, when the dashboard is next read. True when any row changed.
 */
export async function returnStalledApprovalsToPending(ref: DashboardRef, now = Date.now()): Promise<boolean> {
  return returnSessionlessApprovalsToPending(ref, lt(dashboardWork.decidedAt, new Date(now - DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS)))
}

/**
 * A requester who no longer has a role on the agent: what they asked for and
 * nobody has decided is withdrawn. Nothing calls this when the member is
 * removed or leaves. It runs when an Owner next tries to decide one of their
 * requests (`routes/dashboard-requests.ts`), so until then the request stays
 * listed as waiting, and that one attempt is refused. Work already approved
 * goes on. Answers the ids of the requests it withdrew.
 */
export async function withdrawRequestsOfFormerMember(agentSlug: string, userId: string, now = Date.now()): Promise<string[]> {
  const withdrawn = await db.update(dashboardWork)
    .set({ status: 'withdrawn', closedAt: new Date(now) })
    .where(and(
      eq(dashboardWork.agentSlug, agentSlug),
      eq(dashboardWork.requesterUserId, userId),
      eq(dashboardWork.kind, 'request'),
      eq(dashboardWork.status, 'pending'),
    ))
    .returning({ id: dashboardWork.id, dashboardSlug: dashboardWork.dashboardSlug })
  for (const dashboardSlug of new Set(withdrawn.map((row) => row.dashboardSlug))) publishDashboardWorkChanged({ agentSlug, dashboardSlug })
  return withdrawn.map((row) => row.id)
}
