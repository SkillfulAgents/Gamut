import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { agentPoliciesQuery, effectiveAgentPolicy } from '@renderer/lib/agent-policies'
import { apiFetch } from '@renderer/lib/api'
import { agentsListQuery } from '@renderer/hooks/query-options'
import { useChangeInboundXAgentPolicy, useInboundXAgentPolicies } from '@renderer/hooks/use-inbound-x-agent-policies'
import { useUser } from '@renderer/context/user-context'
import type { AgentAvatar } from '@shared/lib/types/agent-avatar'
import type { InboundPolicyCaller } from '@shared/lib/types/inbound-x-agent-policies-schema'

export type Decision = 'allow' | 'review' | 'block'
export type DecisionOrDefault = Decision | 'default'
export type Operation = 'read' | 'invoke'
/** Which way a call goes: `out` = this agent calls the peer, `in` = the peer calls this agent. */
export type Direction = 'out' | 'in'

export interface ConnectionSide {
  /** The row naming the other end; 'default' when it has none. */
  invoke: DecisionOrDefault
  read: DecisionOrDefault
  /** What applies without that row. */
  inheritedInvoke: Decision
  inheritedRead: Decision
  /** What a call gets today. */
  effective: Decision
}

export interface Peer {
  slug: string
  name: string
  displaySlug: string
  avatar?: AgentAvatar | null
  out: ConnectionSide
  in: ConnectionSide
  /** May this person allow more in each direction (a User of both agents)? */
  canWiden: boolean
  /** May this person open the agent's own page? Not one they only learn of because it calls this agent. */
  canOpen: boolean
}

export interface ConnectionsModel {
  self: { slug: string; name: string; avatar?: AgentAvatar | null } | null
  peers: Peer[]
  isLoading: boolean
  /** May this person narrow anything at all (a User of this agent)? */
  canNarrow: boolean
  change: (peer: Peer, direction: Direction, operation: Operation, decision: DecisionOrDefault) => Promise<void>
}

function inboundSide(caller: InboundPolicyCaller | undefined): ConnectionSide {
  if (!caller) return { invoke: 'default', read: 'default', inheritedInvoke: 'review', inheritedRead: 'review', effective: 'review' }
  return {
    invoke: caller.invoke.decision,
    read: caller.read.decision,
    inheritedInvoke: caller.invoke.inherited,
    inheritedRead: caller.read.inherited,
    effective: caller.invoke.effective === 'no-access' ? 'review' : caller.invoke.effective,
  }
}

/**
 * Prototype data for the connection map views: every other agent, with what
 * this agent's calls to it get and what its calls here get, and one way to
 * change either direction (the caller-side route for `out`, the target-side
 * inbound route for `in`).
 */
export function useAgentConnections(agentSlug: string): ConnectionsModel {
  const queryClient = useQueryClient()
  const { isAuthMode, rolesReady, canUseAgent } = useUser()
  const agents = useQuery(agentsListQuery)
  const outbound = useQuery(agentPoliciesQuery(agentSlug))
  const inbound = useInboundXAgentPolicies(agentSlug, true)
  const changeInbound = useChangeInboundXAgentPolicy(agentSlug)
  const changeOutbound = useMutation({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ target, operation, decision }: { target: string; operation: Operation; decision: DecisionOrDefault }) => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/x-agent-policies`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation, targetSlug: target, decision }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => null) as { error?: string } | null)?.error ?? 'Failed to save')
    },
    onSuccess: (_data, { target }) => Promise.all([
      queryClient.invalidateQueries({ queryKey: ['x-agent-policies', agentSlug] }),
      queryClient.invalidateQueries({ queryKey: ['inbound-x-agent-policies', target] }),
      queryClient.invalidateQueries({ queryKey: ['home-graph'] }),
    ]),
  })

  const canNarrow = !isAuthMode || (rolesReady && canUseAgent(agentSlug))

  const peers = useMemo<Peer[]>(() => {
    const policies = outbound.data?.policies ?? []
    const globalOf = (operation: Operation) => policies.find((p) => p.operation === operation && p.targetAgentSlug === null)?.decision ?? 'review'
    const rowOf = (operation: Operation, target: string): DecisionOrDefault => policies.find((p) => p.operation === operation && p.targetAgentSlug === target)?.decision ?? 'default'
    const callers = new Map((inbound.data?.callers ?? []).map((caller) => [caller.slug, caller]))
    const listed = new Map<string, { slug: string; name: string; displaySlug: string; avatar?: AgentAvatar | null; canOpen: boolean }>()
    for (const agent of agents.data ?? []) if (agent.slug !== agentSlug) listed.set(agent.slug, { ...agent, canOpen: true })
    for (const caller of callers.values()) if (!listed.has(caller.slug)) listed.set(caller.slug, { ...caller, canOpen: caller.canAccess })
    return [...listed.values()]
      .map((agent) => ({
        ...agent,
        out: {
          invoke: rowOf('invoke', agent.slug),
          read: rowOf('read', agent.slug),
          inheritedInvoke: globalOf('invoke'),
          inheritedRead: globalOf('read'),
          effective: effectiveAgentPolicy(policies, 'invoke', agent.slug),
        },
        in: inboundSide(callers.get(agent.slug)),
        canWiden: canNarrow && (!isAuthMode || canUseAgent(agent.slug)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [agents.data, outbound.data, inbound.data, agentSlug, canNarrow, isAuthMode, canUseAgent])

  const selfAgent = agents.data?.find((agent) => agent.slug === agentSlug) ?? null

  return {
    self: selfAgent,
    peers,
    isLoading: agents.isLoading || outbound.isLoading || inbound.isLoading,
    canNarrow,
    change: async (peer, direction, operation, decision) => {
      if (direction === 'out') await changeOutbound.mutateAsync({ target: peer.slug, operation, decision })
      else await changeInbound.mutateAsync({ callerSlug: peer.slug, operation, decision })
    },
  }
}

/** Switch a direction off: drop its allow when nothing else lets it in, else pin Review. */
export function disconnectDecision(side: ConnectionSide): DecisionOrDefault {
  return side.invoke === 'allow' && side.inheritedInvoke !== 'allow' ? 'default' : 'review'
}
