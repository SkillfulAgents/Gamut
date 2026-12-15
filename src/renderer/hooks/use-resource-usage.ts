import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { agentResourceUsageResponseSchema, type AgentResourceUsage } from '@shared/lib/container/resource-usage-schema'

/** How often the composer's ring reads; the open tray reads faster. */
export const RESOURCE_USAGE_POLL_MS = 15_000
export const RESOURCE_TRAY_POLL_MS = 5_000

/** The agent's memory reading. null while its container is stopped or predates the reading. */
export function useResourceUsage(agentSlug: string, enabled: boolean, pollMs = RESOURCE_USAGE_POLL_MS) {
  return useQuery<AgentResourceUsage | null>({
    queryKey: ['resource-usage', agentSlug],
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/resource-usage`)
      if (!res.ok) throw new Error('Failed to read resource usage')
      return agentResourceUsageResponseSchema.parse(await res.json()).usage
    },
    enabled,
    refetchInterval: pollMs,
    retry: false,
    refetchOnWindowFocus: false,
  })
}

export function usagePercent(usage: Pick<AgentResourceUsage, 'usedBytes' | 'limitBytes'>): number {
  return usage.limitBytes > 0 ? Math.round((usage.usedBytes / usage.limitBytes) * 100) : 0
}
