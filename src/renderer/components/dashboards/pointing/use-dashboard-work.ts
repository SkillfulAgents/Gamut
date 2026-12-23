import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { dashboardWorkListSchema, type DashboardWorkList } from '@shared/lib/dashboard-work/schema'

/**
 * The work pinned to a dashboard (the agent's marks and comments' places), as
 * the server shows it to this person. Kept fresh by a hint on the agent's feed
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
