/**
 * What the host does when something happens to work pinned to a dashboard: a
 * comment was sent, a turn ended, a dashboard was deleted. Each is called from
 * a path that must not fail on it (a session's start, a turn's end, a
 * deletion), so none of them throws: a failure is reported and the caller goes on.
 */
import { captureException } from '@shared/lib/error-reporting'
import type { DashboardAnchor } from './schema'
import {
  closeDashboardWork,
  deleteDashboardWorkOfDashboard,
  publishDashboardWorkChanged,
  recordDashboardComment,
  type ClosedDashboardWork,
  type DashboardRef,
} from './service'

/** Never a person's words: a tag or a log line is read by people they were not for. */
export function reportDashboardWorkError(error: unknown, operation: string, ref: { agentSlug: string; dashboardSlug?: string }): void {
  captureException(error, {
    tags: { service: 'dashboard-work', operation },
    extra: { agentId: ref.agentSlug, ...(ref.dashboardSlug ? { dashboardSlug: ref.dashboardSlug } : {}) },
  })
}

/**
 * A comment started a session: the dashboard shows the agent at the element the
 * comment pointed at while that session works. The comment is already with the
 * agent, so a failure here costs only the agent's avatar on the dashboard.
 */
export async function dashboardCommentSent(ref: DashboardRef, comment: { userId: string; anchor: DashboardAnchor; sessionId: string }): Promise<void> {
  try {
    // A retry of the same write changed nothing, so there is nothing new to read.
    if (await recordDashboardComment({ ...ref, ...comment })) publishDashboardWorkChanged(ref)
  } catch (error) {
    reportDashboardWorkError(error, 'comment-sent', ref)
  }
}

/** Rows that just closed: their dashboards read again. */
export function announceClosedDashboardWork(agentSlug: string, closed: readonly ClosedDashboardWork[]): void {
  for (const dashboardSlug of new Set(closed.map((row) => row.dashboardSlug))) publishDashboardWorkChanged({ agentSlug, dashboardSlug })
}

/**
 * A session's turn ended, or failed: the dashboard work it was doing is over.
 * Called for every session of every agent, so it is one indexed update that
 * usually changes nothing.
 */
export async function dashboardWorkEnded(agentSlug: string, sessionId: string): Promise<void> {
  try {
    announceClosedDashboardWork(agentSlug, await closeDashboardWork(agentSlug, { ended: sessionId }))
  } catch (error) {
    reportDashboardWorkError(error, 'work-ended', { agentSlug })
  }
}

/** A dashboard was deleted: what was pinned to it goes too. */
export async function dashboardDeleted(ref: DashboardRef): Promise<void> {
  try {
    await deleteDashboardWorkOfDashboard(ref)
  } catch (error) {
    reportDashboardWorkError(error, 'dashboard-deleted', ref)
  }
}
