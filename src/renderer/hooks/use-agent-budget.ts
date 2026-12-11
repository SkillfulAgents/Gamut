import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { agentBudgetSchema } from '@shared/lib/types/usage'

export function useAgentBudget(agentSlug: string) {
  return useQuery({
    queryKey: ['agent-budget', agentSlug],
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${agentSlug}/budget`)
      if (!res.ok) throw new Error('Failed to fetch agent spend')
      return agentBudgetSchema.parse(await res.json())
    },
    enabled: !!agentSlug,
    // Spend also leaves a window as time passes, with no turn to announce it.
    refetchInterval: 60_000,
  })
}
