/**
 * How a cursor position gets from one open dashboard to the others: an
 * AppState topic with one channel per agent and dashboard.
 *
 * A topic, not a namespace: AppState retains nothing on a topic, and a cursor
 * must never be stored. It is also not the notifications feed, whose events
 * reach every member of the agent and mean "refetch"; a position is the data
 * itself and only matters to people who have this dashboard open.
 */
import type { DashboardRef } from '../dashboard-work/service'
import { appState, defineTopic, type Channel, type Subscription } from '../app-state'
import { dashboardPointerEventSchema, type DashboardPointerEvent } from './pointer-schema'

const dashboardPointerEvents = defineTopic({
  name: 'events:dashboard:pointer',
  schema: dashboardPointerEventSchema,
})

function dashboardPointerChannel(ref: DashboardRef): Channel<DashboardPointerEvent> {
  return dashboardPointerEvents.channel(ref.agentSlug, ref.dashboardSlug)
}

/** Sends one event to everyone following this dashboard. Rejects an event the schema refuses. */
export async function publishDashboardPointer(ref: DashboardRef, event: DashboardPointerEvent): Promise<void> {
  await appState().publish(dashboardPointerChannel(ref), event)
}

/**
 * Follows one dashboard's cursor events until `signal` aborts or the returned
 * subscription is ended. Nothing published before this resolves is replayed.
 */
export function subscribeToDashboardPointer(
  ref: DashboardRef,
  listener: (event: DashboardPointerEvent) => void,
  options: { signal?: AbortSignal } = {},
): Promise<Subscription> {
  return appState().subscribe([dashboardPointerChannel(ref)], listener, options)
}
