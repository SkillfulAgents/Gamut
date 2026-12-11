import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { agentBudgetSchema } from '@shared/lib/types/usage'

/** `poll: false` for long lists, where each row refetching every minute would add up: the feed still refreshes them. */
export function useAgentBudget(agentSlug: string, { poll = true }: { poll?: boolean } = {}) {
  return useQuery({
    queryKey: ['agent-budget', agentSlug],
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${agentSlug}/budget`)
      if (!res.ok) throw new Error('Failed to fetch agent spend')
      return agentBudgetSchema.parse(await res.json())
    },
    enabled: !!agentSlug,
    // Spend also leaves a window as time passes, with no turn to announce it.
    refetchInterval: poll ? 60_000 : false,
  })
}
