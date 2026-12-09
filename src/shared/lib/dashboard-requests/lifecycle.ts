/**
 * What the host does when work pinned to a dashboard changes state: tell open
 * dashboards to read again, and tell the people it concerns. Kept apart from
 * the service so the service stays database-only and testable on its own.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { agentAcl, user } from '@shared/lib/db/schema'
import { captureException } from '@shared/lib/error-reporting'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import { getAgentRecord } from '@shared/lib/services/agent-service'
import { closeDashboardWork, publishDashboardRequestsChanged, type ClosedDashboardWork, type DashboardRef } from './service'

/** Never request text: a tag or a log line is read by people the request was not for. */
export function reportDashboardRequestError(error: unknown, operation: string, ref: { agentSlug: string; dashboardSlug?: string }): void {
  captureException(error, {
    tags: { service: 'dashboard-requests', operation },
    extra: { agentId: ref.agentSlug, ...(ref.dashboardSlug ? { dashboardSlug: ref.dashboardSlug } : {}) },
  })
}

async function agentName(agentSlug: string): Promise<string> {
  return (await getAgentRecord(agentSlug).catch(() => null))?.name || agentSlug
}

/**
 * The people who decide a request: the agent's Owners who have joined. Someone
 * invited who has not signed in yet is left out (docs/team-directory.md). An
 * instance admin who is not a member can decide too, but is not told: they
 * have no row here.
 */
async function ownerUserIds(agentSlug: string): Promise<string[]> {
  const rows = await db.select({ userId: agentAcl.userId }).from(agentAcl)
    .innerJoin(user, eq(user.id, agentAcl.userId))
    .where(and(eq(agentAcl.agentSlug, agentSlug), eq(agentAcl.role, 'owner'), eq(user.status, 'active')))
    .all()
  return rows.map((row) => row.userId)
}

/**
 * Telling people is never what fails the thing they are told about: the
 * request is already stored or decided, and the dashboard shows it either way.
 */
async function bestEffort(ref: DashboardRef, tell: () => Promise<void>): Promise<void> {
  try {
    await tell()
  } catch (error) {
    reportDashboardRequestError(error, 'notify', ref)
  }
}

export function notifyRequestRaised(ref: DashboardRef, request: { id: string; requesterName: string; body: string }): Promise<void> {
  return bestEffort(ref, async () => notificationManager.triggerDashboardRequest({
    ...ref,
    requestId: request.id,
    recipientUserIds: await ownerUserIds(ref.agentSlug),
    title: `${request.requesterName} requested a change on one of ${await agentName(ref.agentSlug)}'s dashboards`,
    body: request.body,
  }))
}

export function notifyRequestDecided(
  ref: DashboardRef,
  request: { id: string; requesterUserId: string; deciderName: string },
  decision: { approved: true; sessionId: string } | { approved: false; reason: string | undefined },
): Promise<void> {
  return bestEffort(ref, async () => {
    const name = await agentName(ref.agentSlug)
    await notificationManager.triggerDashboardRequest({
      ...ref,
      requestId: request.id,
      recipientUserIds: [request.requesterUserId],
      ...(decision.approved
        ? { sessionId: decision.sessionId, title: `${request.deciderName} approved your request`, body: `${name} is working on it.` }
        : { title: `${request.deciderName} declined your request`, body: decision.reason || `Your request to ${name} was declined.` }),
    })
  })
}

/** Rows that just closed: their dashboards read again, and a Viewer whose request is done is told. */
export async function announceClosedDashboardWork(agentSlug: string, closed: readonly ClosedDashboardWork[]): Promise<void> {
  if (closed.length === 0) return
  for (const dashboardSlug of new Set(closed.map((row) => row.dashboardSlug))) publishDashboardRequestsChanged({ agentSlug, dashboardSlug })
  for (const row of closed) {
    const { requesterUserId } = row
    if (row.kind !== 'request' || !requesterUserId) continue
    const ref = { agentSlug, dashboardSlug: row.dashboardSlug }
    await bestEffort(ref, async () => notificationManager.triggerDashboardRequest({
      ...ref,
      requestId: row.id,
      ...(row.sessionId ? { sessionId: row.sessionId } : {}),
      recipientUserIds: [requesterUserId],
      title: `${await agentName(agentSlug)} finished your request`,
      body: 'Open the dashboard to see what changed.',
    }))
  }
}

/**
 * A session's turn ended (or failed): the dashboard work it was doing is over.
 * Called for every session of every agent, so it is one indexed update that
 * usually changes nothing. Never throws: a turn's end must not fail on it.
 */
export async function dashboardWorkEnded(agentSlug: string, sessionId: string): Promise<void> {
  try {
    await announceClosedDashboardWork(agentSlug, await closeDashboardWork(agentSlug, { ended: sessionId }))
  } catch (error) {
    reportDashboardRequestError(error, 'work-ended', { agentSlug })
  }
}
