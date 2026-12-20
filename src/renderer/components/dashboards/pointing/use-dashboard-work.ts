import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import type { DashboardRequestDecision } from '@shared/lib/dashboard-work/request-schema'
import { dashboardWorkListSchema, type DashboardAnchor, type DashboardWorkList } from '@shared/lib/dashboard-work/schema'

/**
 * The work pinned to a dashboard (the agent's marks, comments' places and
 * Viewers' requests), as the server shows it to this person. Kept fresh by a hint on the agent's feed
 * channel (`dashboard_work_changed`, handled in the global notification
 * handler), so nothing here polls.
 */

function dashboardWorkKey(agentSlug: string, dashboardSlug: string) {
  return ['dashboard-work', agentSlug, dashboardSlug] as const
}

/** The feed said this dashboard's work changed: every open view of it reads again. */
export function invalidateDashboardWork(queryClient: QueryClient, agentSlug: string, dashboardSlug: string): void {
  void queryClient.invalidateQueries({ queryKey: dashboardWorkKey(agentSlug, dashboardSlug) })
}

function dashboardUrl(agentSlug: string, dashboardSlug: string): string {
  return `/api/agents/${encodeURIComponent(agentSlug)}/dashboards/${encodeURIComponent(dashboardSlug)}`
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
export function useDashboardWork(agentSlug: string, dashboardSlug: string, enabled: boolean) {
  return useQuery<DashboardWorkList>({
    queryKey: dashboardWorkKey(agentSlug, dashboardSlug),
    queryFn: async () => {
      const res = await apiFetch(`${dashboardUrl(agentSlug, dashboardSlug)}/work`)
      if (!res.ok) throw new Error('Failed to load what is pinned to the dashboard')
      return dashboardWorkListSchema.parse(await res.json())
    },
    enabled,
  })
}

/** The person has been shown the dashboard's finished work up to `through`. Their own bookkeeping: nothing anyone sees changes, so the list is not read again. */
export function useMarkDashboardWorkSeen(agentSlug: string, dashboardSlug: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (through: number) => send(`${dashboardUrl(agentSlug, dashboardSlug)}/work/seen`, { through }),
    // The cached list knows at once, so coming back to this dashboard before the next read does not show it again.
    onMutate: (through) => {
      queryClient.setQueryData<DashboardWorkList>(dashboardWorkKey(agentSlug, dashboardSlug), (list) => (
        list ? { ...list, seenThrough: Math.max(list.seenThrough, through) } : list
      ))
    },
    meta: { skipGlobalErrorToast: true },
  })
}

/**
 * Raise, decide and withdraw a Viewer's request. Each rereads the list: the
 * hint also arrives, but not before the person looks. A refusal ("already
 * decided", "ten waiting") is shown where the person acted, on the card or in
 * the composer, so it is not also a toast.
 */
export function useDashboardRequestActions(agentSlug: string, dashboardSlug: string) {
  const queryClient = useQueryClient()
  const url = `${dashboardUrl(agentSlug, dashboardSlug)}/requests`
  const onSettled = () => invalidateDashboardWork(queryClient, agentSlug, dashboardSlug)
  const meta = { skipGlobalErrorToast: true }
  const raise = useMutation({
    mutationFn: (request: { anchor: DashboardAnchor; body: string }) => send(url, request),
    onSettled,
    meta,
  })
  const decide = useMutation({
    mutationFn: ({ requestId, decision }: { requestId: string; decision: DashboardRequestDecision }) =>
      send(`${url}/${encodeURIComponent(requestId)}/decision`, decision),
    onSettled,
    meta,
  })
  const withdraw = useMutation({
    mutationFn: (requestId: string) => send(`${url}/${encodeURIComponent(requestId)}/withdraw`, {}),
    onSettled,
    meta,
  })
  return { raise, decide, withdraw }
}
