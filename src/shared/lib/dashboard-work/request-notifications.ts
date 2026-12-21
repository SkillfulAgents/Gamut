/**
 * Who is told what about a Viewer's request: the agent's Owners when it is
 * raised, the Viewer when it is decided and when the work it started ends.
 */
import { captureException } from '@shared/lib/error-reporting'
import { notificationManager } from '@shared/lib/notifications/notification-manager'
import { getJoinedAgentOwnerUserIds } from '@shared/lib/services/agent-owner'
import { getAgentRecord } from '@shared/lib/services/agent-service'
import { deleteDashboardRequestNotifications } from '@shared/lib/services/notification-service'
import type { ClosedDashboardWork, DashboardRef } from './service'

/** The agent's name, for work that closes: at a turn's end there is no route, and so no agent already read. The routes pass theirs in. */
async function agentName(agentSlug: string): Promise<string> {
  return (await getAgentRecord(agentSlug).catch(() => null))?.name || agentSlug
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

/**
 * A request was raised: the people who decide it are told, the agent's Owners
 * who have joined. An instance admin who is not a member can decide too, but
 * is not told: they have no row among the agent's members.
 */
export function notifyRequestRaised(ref: DashboardRef, request: { id: string; requesterName: string; agentName: string; body: string }): Promise<void> {
  return bestEffort(ref, async () => notificationManager.triggerDashboardRequest({
    ...ref,
    requestId: request.id,
    recipientUserIds: await getJoinedAgentOwnerUserIds(ref.agentSlug),
    title: `${request.requesterName} requested a change on one of ${request.agentName}'s dashboards`,
    body: request.body,
  }))
}

export function notifyRequestDecided(
  ref: DashboardRef,
  request: { id: string; requesterUserId: string; deciderName: string; agentName: string },
  decision: { approved: true; sessionId: string } | { approved: false; reason: string | undefined },
): Promise<void> {
  return bestEffort(ref, async () => notificationManager.triggerDashboardRequest({
    ...ref,
    requestId: request.id,
    recipientUserIds: [request.requesterUserId],
    ...(decision.approved
      ? { sessionId: decision.sessionId, title: `${request.deciderName} approved your request`, body: `${request.agentName} is working on it.` }
      : { title: `${request.deciderName} declined your request`, body: decision.reason || `Your request to ${request.agentName} was declined.` }),
  }))
}

/**
 * Requests that were withdrawn: what the Owners were told about them leaves
 * their inboxes, where it would open a dashboard that no longer shows the
 * request. A notice already on screen stays there.
 */
export function forgetWithdrawnRequests(ref: DashboardRef, requestIds: readonly string[]): Promise<void> {
  return bestEffort(ref, async () => {
    await deleteDashboardRequestNotifications(ref.agentSlug, requestIds)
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
