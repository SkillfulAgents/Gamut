import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { ApiMessageSender, ApiSessionAgentParticipant } from '@shared/lib/types/api'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'

/** A person in a session's roster. `role` is null for someone who wrote here and has since lost access. */
export interface RosterPerson {
  type: 'person'
  key: string
  person: ApiMessageSender
  role: AgentMember['role'] | null
  isSelf: boolean
}

/** Another agent in a session's roster. Never the session's own agent. */
export interface RosterAgent {
  type: 'agent'
  key: string
  agent: ApiSessionAgentParticipant
}

export type RosterEntry = RosterPerson | RosterAgent

/**
 * Everyone a session's list names, each in exactly one group. The row of
 * faces draws `tookPart`; `hasAccess` (members who never wrote here) is in the
 * list only: access belongs to the agent, and already shows on its own row.
 */
export interface SessionRoster {
  tookPart: RosterEntry[]
  hasAccess: RosterEntry[]
}

export function rosterEntryName(entry: RosterEntry): string {
  return entry.type === 'agent' ? entry.agent.name : entry.person.name || entry.person.email
}

/**
 * Sorts a session's people and agents into the list's groups. Who took part
 * comes from the session (its message authors), in the order they first
 * wrote; who has access comes from the agent's members. Invited members have
 * no account yet and are left out, as the member stack leaves them out.
 */
export function buildSessionRoster({ selfId, participants, agentParticipants, members, memberAgents }: {
  selfId: string | null
  participants: readonly ApiMessageSender[]
  agentParticipants: readonly ApiSessionAgentParticipant[]
  members: readonly AgentMember[]
  memberAgents: readonly MemberAgent[]
}): SessionRoster {
  const roles = new Map(members.map(member => [member.id, member.role]))
  const person = (profile: ApiMessageSender): RosterPerson => ({
    type: 'person', key: `user:${profile.id}`, person: profile, role: roles.get(profile.id) ?? null, isSelf: profile.id === selfId,
  })
  const agent = ({ slug, name, avatar }: ApiSessionAgentParticipant): RosterAgent => ({ type: 'agent', key: `agent:${slug}`, agent: { slug, name, avatar } })

  const tookPart: RosterEntry[] = [...participants.map(person), ...agentParticipants.map(agent)]
  const listed = new Set(tookPart.map(entry => entry.key))
  const hasAccess: RosterEntry[] = [
    ...members.filter(member => !member.invited).map(person),
    ...memberAgents.map(agent),
  ].filter(entry => !listed.has(entry.key))
  return { tookPart, hasAccess }
}

/** The faces of the row: everyone who took part except the viewer, who knows they are there. */
export function rosterRowEntries(roster: SessionRoster): RosterEntry[] {
  return roster.tookPart.filter(entry => !(entry.type === 'person' && entry.isSelf))
}

/** The row in words, for a screen reader: the faces themselves are decoration. */
export function rosterSentence(roster: SessionRoster): string {
  const names = rosterRowEntries(roster).map(rosterEntryName)
  return `Took part: ${names.join(', ')}. Show everyone`
}
