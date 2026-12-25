import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { AGENT_MEMBER_AGENTS_QUERY_KEY } from '@renderer/hooks/use-agent-member-agents'
import {
  inboundXAgentPoliciesSchema,
  type InboundPolicyChange,
} from '@shared/lib/types/inbound-x-agent-policies-schema'

const queryKey = (agentSlug: string) => ['inbound-x-agent-policies', agentSlug] as const

/** Every other agent's read and invoke policy on this one ("Who can call this agent"). */
export function useInboundXAgentPolicies(agentSlug: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKey(agentSlug),
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/inbound-x-agent-policies`)
      if (!res.ok) throw new Error('Failed to load the agents that can call this agent')
      return inboundXAgentPoliciesSchema.parse(await res.json())
    },
    enabled,
  })
}

/** Change one caller's policy on this agent, from this agent's side. */
export function useChangeInboundXAgentPolicy(agentSlug: string) {
  const queryClient = useQueryClient()
  return useMutation({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async (change: InboundPolicyChange) => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/inbound-x-agent-policies`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(data?.error ?? 'Failed to save permission')
      }
    },
    onSuccess: (_data, { callerSlug }) => Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKey(agentSlug) }),
      queryClient.invalidateQueries({ queryKey: ['inbound-x-agent', agentSlug] }),
      queryClient.invalidateQueries({ queryKey: ['x-agent-policies', callerSlug] }),
      queryClient.invalidateQueries({ queryKey: ['home-graph'] }),
      queryClient.invalidateQueries({ queryKey: AGENT_MEMBER_AGENTS_QUERY_KEY }),
    ]),
  })
}
