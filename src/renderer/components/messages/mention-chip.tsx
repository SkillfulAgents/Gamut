import { useMemo } from 'react'
import { Bot } from 'lucide-react'
import type { ApiAgent } from '@shared/lib/types/api'
import { agentForSlug, formatChipMarker, type Chip } from '@renderer/lib/chip-marker'
import { useAgents } from '@renderer/hooks/use-agents'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { AgentAvatar } from '@renderer/components/agents/agent-avatar/agent-avatar'
import type { ChipAgent, ChipContext, ChipPerson } from './composer-chips'

export { agentForSlug } from '@renderer/lib/chip-marker'

/** A mention reads the same in the composer and in a sent bubble. */
export const MENTION_CHIP_CLASS =
  'inline-flex items-baseline gap-1 rounded-sm bg-violet-500/10 px-1 text-[0.92em] font-normal text-violet-700 dark:bg-violet-400/15 dark:text-violet-300 [&_[data-chip-icon]]:self-center'

/**
 * The @ is centred on lowercase letters, so beside the capital a name starts
 * with it sits low. Raised to sit level with the capitals; the font has no
 * case-sensitive form that would do it.
 */
export const MENTION_AT_CLASS = 'relative -top-[0.08em]'

const AVATAR_SIZE = 18

// Plain objects, so React Query keeps the result when a refetch (an agent's status) changes nothing here.
function toChipAgents(agents: ApiAgent[]): ChipAgent[] {
  return agents.map((agent) => ({ slug: agent.slug, displaySlug: agent.displaySlug, name: agent.name, avatar: agent.avatar }))
}

/** The people and agents mentions can name, as `ChipContext` carries them. */
export function useMentionDirectory(agentSlug: string | undefined): Pick<ChipContext, 'members' | 'agents'> {
  const { data: memberList } = useAgentMembers(agentSlug ?? '', !!agentSlug)
  const { data: agentList } = useAgents({ select: toChipAgents, poll: false })
  const members = useMemo(
    () => memberList && new Map<string, ChipPerson>(memberList.map((member) => [member.id, member])),
    [memberList],
  )
  const agents = useMemo(() => agentList && new Map(agentList.map((agent) => [agent.slug, agent])), [agentList])
  return useMemo(() => ({ members, agents }), [members, agents])
}

function AgentIcon({ agent }: { agent: ChipAgent | undefined }) {
  return agent?.avatar
    ? <AgentAvatar agent={agent} size={AVATAR_SIZE} />
    : <Bot className="size-4 shrink-0" aria-hidden />
}

export function AgentMentionIcon({ chip, context }: { chip: Chip; context: ChipContext }) {
  return <AgentIcon agent={agentForSlug(context.agents, chip.referent)} />
}

/** A mention in a sent message: the same chip the composer drew. A teammate's is just their name. */
export function MentionChip({ chip, agentSlug }: { chip: Chip; agentSlug?: string }) {
  const { agents } = useMentionDirectory(agentSlug)
  const agent = chip.kind === 'agent' ? agentForSlug(agents, chip.referent) : undefined
  // The transcript uses a display slug, the editor and access checks use the id.
  const marker = formatChipMarker(agent ? { ...chip, referent: agent.slug } : chip)
  return (
    <span data-chip={marker} className={MENTION_CHIP_CLASS} data-testid={`${chip.kind}-mention`}>
      {chip.kind === 'agent' && (
        <span data-chip-icon="">
          <AgentIcon agent={agent} />
        </span>
      )}
      <span><span className={MENTION_AT_CLASS}>@</span>{chip.label}</span>
    </span>
  )
}
