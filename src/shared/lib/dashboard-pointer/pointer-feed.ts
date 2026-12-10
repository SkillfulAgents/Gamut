/**
 * How a cursor position gets from one open dashboard to the others: an
 * AppState topic with one channel per agent and dashboard.
 *
 * A topic, not a namespace: AppState retains nothing on a topic, and a cursor
 * must never be stored. It is also not the notifications feed, whose events
 * reach every member of the agent and mean "refetch"; a position is the data
 * itself and only matters to people who have this dashboard open.
 */
import { appState, defineTopic, type Channel, type Subscription } from '../app-state'
import { defineFixedWindow, type FixedWindowHit } from '../app-state/fixed-window'
import {
  DASHBOARD_POINTER_RATE_LIMIT,
  DASHBOARD_POINTER_RATE_WINDOW_MS,
  dashboardPointerEventSchema,
  type DashboardPointerEvent,
} from './pointer-schema'

/** One dashboard of one agent: what a cursor is on. `agentSlug` is the agent's canonical id. */
export interface DashboardPointerRef {
  agentSlug: string
  dashboardSlug: string
}

const dashboardPointerEvents = defineTopic({
  name: 'events:dashboard:pointer',
  schema: dashboardPointerEventSchema,
})

/**
 * Reports one person may post to one agent's dashboards. The browser already
 * sends at most ten a second; this bounds a client that does not, since every
 * report is sent on to everyone who has the dashboard open. Per agent, not per
 * dashboard: a person has one pointer, and a slug is the caller's word, so a
 * window per slug would be a new allowance for every name made up.
 */
const dashboardPointerReports = defineFixedWindow({
  name: 'rate:dashboard:pointer',
  limit: DASHBOARD_POINTER_RATE_LIMIT,
  windowMs: DASHBOARD_POINTER_RATE_WINDOW_MS,
})

/** Where one dashboard's cursor events are published, for tests and diagnostics. */
export function dashboardPointerChannel(ref: DashboardPointerRef): Channel<DashboardPointerEvent> {
  return dashboardPointerEvents.channel(ref.agentSlug, ref.dashboardSlug)
}

/** Sends one event to everyone following this dashboard. Rejects an event the schema refuses. */
export async function publishDashboardPointer(ref: DashboardPointerRef, event: DashboardPointerEvent): Promise<void> {
  await appState().publish(dashboardPointerChannel(ref), event)
}

/**
 * Follows one dashboard's cursor events until `signal` aborts or the returned
 * subscription is ended. Nothing published before this resolves is replayed.
 */
export function subscribeToDashboardPointer(
  ref: DashboardPointerRef,
  listener: (event: DashboardPointerEvent) => void,
  options: { signal?: AbortSignal } = {},
): Promise<Subscription> {
  return appState().subscribe([dashboardPointerChannel(ref)], listener, options)
}

/** Counts one report by `userId` against their window on this agent, and says whether it is within the limit. */
export function admitDashboardPointerReport(agentSlug: string, userId: string): Promise<FixedWindowHit> {
  return dashboardPointerReports.hit(dashboardPointerReports.key(agentSlug, userId))
}
