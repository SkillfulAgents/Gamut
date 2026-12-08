import { describe, expect, it } from 'vitest'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import { buildSessionRoster, rosterEntryName, rosterRowEntries, rosterSentence } from './presence-roster'

const profile = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue' as const })
const member = (id: string, name: string, role: AgentMember['role'], invited?: true): AgentMember => ({ ...profile(id, name), role, ...(invited ? { invited } : {}) })
const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
const scout: MemberAgent = { slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }

const input = {
  selfId: 'maya',
  participants: [profile('maya', 'Maya Chen'), profile('sam', 'Sam Rivera'), profile('gone', 'Former Member')],
  agentParticipants: [triage],
  members: [member('maya', 'Maya Chen', 'owner'), member('sam', 'Sam Rivera', 'user'), member('nora', 'Nora Patel', 'viewer'), member('ivy', 'Ivy', 'user', true)],
  memberAgents: [scout, { ...triage, role: 'user' as const, readDecision: 'allow' as const }],
}

describe('buildSessionRoster', () => {
  const roster = buildSessionRoster(input)

  it('lists who wrote under took part, people then agents, in the order given', () => {
    expect(roster.tookPart.map(rosterEntryName)).toEqual(['Maya Chen', 'Sam Rivera', 'Former Member', 'Support Triage'])
  })

  it('lists members who never wrote under has access, without invited people', () => {
    expect(roster.hasAccess.map(rosterEntryName)).toEqual(['Nora Patel', 'Scout'])
  })

  it('names each person and agent in exactly one group', () => {
    const keys = [...roster.tookPart, ...roster.hasAccess].map(entry => entry.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('gives a member their role, and none to someone who wrote and lost access', () => {
    const roles = Object.fromEntries(roster.tookPart.flatMap(entry => entry.type === 'person' ? [[entry.person.id, entry.role]] : []))
    expect(roles).toEqual({ maya: 'owner', sam: 'user', gone: null })
  })

  it('marks the viewer, and leaves them out of the row but not the list', () => {
    expect(roster.tookPart.find(entry => entry.type === 'person' && entry.isSelf)?.key).toBe('user:maya')
    expect(rosterRowEntries(roster).map(rosterEntryName)).toEqual(['Sam Rivera', 'Former Member', 'Support Triage'])
  })

  it('says the row in words', () => {
    expect(rosterSentence(roster)).toBe('Took part: Sam Rivera, Former Member, Support Triage. Show everyone')
  })

  it('falls back to the email of a person with no name', () => {
    const unnamed = buildSessionRoster({ ...input, participants: [profile('x', '')], agentParticipants: [] })
    expect(unnamed.tookPart.map(rosterEntryName)).toEqual(['x@example.test'])
  })
})
