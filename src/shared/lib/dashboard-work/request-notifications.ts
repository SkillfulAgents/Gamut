/**
 * Who is told what about a Viewer's request: the agent's Owners when it is
 * raised, the Viewer when it is decided and when the work it started ends.
 */
import { and, eq } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { agentAcl, user } from '@shared/lib/db/schema'
import { captureException } from '@shared/lib/error-reporting'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import { getAgentRecord } from '@shared/lib/services/agent-service'
import type { ClosedDashboardWork, DashboardRef } from './service'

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
 * Ids only in the report: the request's text is not for whoever reads a log.
 */
async function bestEffort(ref: DashboardRef, tell: () => Promise<void>): Promise<void> {
  try {
    await tell()
  } catch (error) {
    captureException(error, { tags: { service: 'dashboard-work', operation: 'notify' }, extra: { agentId: ref.agentSlug, dashboardSlug: ref.dashboardSlug } })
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

/**
 * Work that just closed: a Viewer whose request is over is told how it ended.
 * "Finished" is said only when the agent marked a change and the turn did not
 * fail: a turn also ends on an error, on a stop, and on the agent asking a
 * question, and none of those is the request done. `failed` is known only
 * when the host saw the turn end.
 */
export async function notifyRequestsClosed(agentSlug: string, closed: readonly ClosedDashboardWork[], turn: { failed: boolean }): Promise<void> {
  for (const row of closed) {
    const { requesterUserId } = row
    if (row.kind !== 'request' || !requesterUserId) continue
    const ref = { agentSlug, dashboardSlug: row.dashboardSlug }
    await bestEffort(ref, async () => notificationManager.triggerDashboardRequest({
      ...ref,
      requestId: row.id,
      ...(row.sessionId ? { sessionId: row.sessionId } : {}),
      recipientUserIds: [requesterUserId],
      ...(row.marked && !turn.failed
        ? { title: `${await agentName(agentSlug)} finished your request`, body: 'Open the dashboard to see what changed.' }
        : {
            title: `${await agentName(agentSlug)} stopped working on your request`,
            body: turn.failed ? 'It ran into an error before it finished.' : 'It did not mark a change on the dashboard. Open the session to see what it said.',
          }),
    }))
  }
}
