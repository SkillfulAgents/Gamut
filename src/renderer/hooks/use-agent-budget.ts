import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import type { z } from 'zod'
import { agentBudgetSchema } from '@shared/lib/types/usage'
import type { AgentBudgetLimitPatch } from '@shared/lib/config/agent-budget-schema'

export type AgentBudget = z.infer<typeof agentBudgetSchema>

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

export function useUpdateAgentBudget(agentSlug: string) {
  const queryClient = useQueryClient()
  return useMutation<void, Error, AgentBudgetLimitPatch>({
    mutationFn: async (patch) => {
      const res = await apiFetch(`/api/agents/${agentSlug}/budget`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!res.ok) {
        const payload: { error?: unknown } | null = await res.json().catch(() => null)
        throw new Error(typeof payload?.error === 'string' ? payload.error : 'Could not save the limit. Try again.')
      }
    },
    // The dialog shows a failed save itself.
    meta: { skipGlobalErrorToast: true },
    // Settles once the meters have reloaded, so a closing dialog never shows the old limit.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['agent-budget', agentSlug] }),
  })
}
