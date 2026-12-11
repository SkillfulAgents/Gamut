import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import {
  dashboardRequestListSchema,
  type DashboardRequestAnchor,
  type DashboardRequestDecision,
  type DashboardRequestList,
} from '@shared/lib/dashboard-requests/schema'

/**
 * A dashboard's requests, comments' places and the agent's marks, as the
 * server shows them to this person. Kept fresh by a hint on the agent's feed
 * channel (`dashboard_requests_changed`, handled in the global notification
 * handler), so nothing here polls.
 */

export function dashboardRequestsKey(agentSlug: string, dashboardSlug: string) {
  return ['dashboard-requests', agentSlug, dashboardSlug] as const
}

/** The feed said this dashboard's requests changed: every open view of it reads again. */
export function invalidateDashboardRequests(queryClient: QueryClient, agentSlug: string, dashboardSlug: string): void {
  void queryClient.invalidateQueries({ queryKey: dashboardRequestsKey(agentSlug, dashboardSlug) })
}

function requestsUrl(agentSlug: string, dashboardSlug: string): string {
  return `/api/agents/${encodeURIComponent(agentSlug)}/dashboards/${encodeURIComponent(dashboardSlug)}/requests`
}

async function send(url: string, body: unknown): Promise<unknown> {
  const res = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    const message = typeof json === 'object' && json !== null && typeof (json as { error?: unknown }).error === 'string'
      ? (json as { error: string }).error
      : 'Something went wrong'
    throw new Error(message)
  }
  return json
}

/** `agentSlug` is the agent's canonical id: the feed's hints name the agent by it. */
export function useDashboardRequests(agentSlug: string, dashboardSlug: string, enabled: boolean) {
  return useQuery<DashboardRequestList>({
    queryKey: dashboardRequestsKey(agentSlug, dashboardSlug),
    queryFn: async () => {
      const res = await apiFetch(requestsUrl(agentSlug, dashboardSlug))
      if (!res.ok) throw new Error('Failed to load the dashboard\'s requests')
      return dashboardRequestListSchema.parse(await res.json())
    },
    enabled,
  })
}

/** Raise, decide and withdraw. Each rereads the list: the hint also arrives, but not before the person looks. */
export function useDashboardRequestActions(agentSlug: string, dashboardSlug: string) {
  const queryClient = useQueryClient()
  const url = requestsUrl(agentSlug, dashboardSlug)
  const onSettled = () => invalidateDashboardRequests(queryClient, agentSlug, dashboardSlug)
  const raise = useMutation({
    mutationFn: (request: { anchor: DashboardRequestAnchor; body: string }) => send(url, request),
    onSettled,
  })
  const decide = useMutation({
    mutationFn: ({ requestId, decision }: { requestId: string; decision: DashboardRequestDecision }) =>
      send(`${url}/${encodeURIComponent(requestId)}/decision`, decision),
    onSettled,
  })
  const withdraw = useMutation({
    mutationFn: (requestId: string) => send(`${url}/${encodeURIComponent(requestId)}/withdraw`, {}),
    onSettled,
  })
  // The person's own bookkeeping: nothing anyone sees changes, so the list is not read again.
  const markSeen = useMutation({
    mutationFn: (through: number) => send(`${url}/seen`, { through }),
    // The cached list knows at once, so coming back to this dashboard before the next read does not show it again.
    onMutate: (through) => {
      queryClient.setQueryData<DashboardRequestList>(dashboardRequestsKey(agentSlug, dashboardSlug), (list) => (
        list ? { ...list, seenThrough: Math.max(list.seenThrough, through) } : list
      ))
    },
    meta: { skipGlobalErrorToast: true },
  })
  return { raise, decide, withdraw, markSeen }
}

/**
 * Where a comment that was just sent points, for the session it started. The
 * comment itself is already with the agent: a failure here costs only the
 * agent's avatar on the dashboard, so it is not the comment's failure.
 */
export async function recordDashboardCommentAnchor(agentSlug: string, dashboardSlug: string, comment: { anchor: DashboardRequestAnchor; sessionId: string }): Promise<void> {
  try {
    await send(requestsUrl(agentSlug, dashboardSlug), comment)
  } catch (error) {
    console.error('Failed to record where the dashboard comment points:', error)
  }
}
