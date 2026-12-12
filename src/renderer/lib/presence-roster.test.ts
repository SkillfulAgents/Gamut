import { describe, expect, it } from 'vitest'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import { buildSessionRoster, nameAFewAndCountTheRest, rosterEntryName, rosterRowEntries, rosterSentence } from './presence-roster'

const profile = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue' as const })
const member = (id: string, name: string, role: AgentMember['role'], invited?: true): AgentMember => ({ ...profile(id, name), role, ...(invited ? { invited } : {}) })
const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
const scout: MemberAgent = { slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }

const input = {
  selfId: 'maya',
  participants: [profile('maya', 'Maya Chen'), { ...profile('sam', 'Sam Rivera'), lastWroteAt: '2026-12-07T10:00:00.000Z', lastMessageId: 'm-sam' }, profile('gone', 'Former Member')],
  agentParticipants: [{ ...triage, lastWroteAt: '2026-12-07T11:00:00.000Z', lastMessageId: 'm-triage' }],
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

  it('carries each writer\'s last message, and none for someone who never wrote', () => {
    const last = Object.fromEntries([...roster.tookPart, ...roster.hasAccess].map(entry => [entry.key, entry.lastWrote]))
    expect(last['user:sam']).toEqual({ at: '2026-12-07T10:00:00.000Z', messageId: 'm-sam' })
    expect(last['agent:triage']).toEqual({ at: '2026-12-07T11:00:00.000Z', messageId: 'm-triage' })
    expect(last['user:nora']).toBeNull()
    expect(last['agent:scout']).toBeNull()
  })

  it('keeps each person\'s stored color, for a writer and for a member who never wrote', () => {
    const colored = buildSessionRoster({
      ...input,
      participants: [{ ...profile('sam', 'Sam Rivera'), avatarColor: 'tonal-pink' }],
      members: [{ ...member('nora', 'Nora Patel', 'viewer'), avatarColor: 'tonal-teal' }],
    })
    const colors = Object.fromEntries([...colored.tookPart, ...colored.hasAccess].flatMap(entry => entry.type === 'person' ? [[entry.person.id, entry.person.avatarColor]] : []))
    expect(colors).toEqual({ sam: 'tonal-pink', nora: 'tonal-teal' })
  })

  it('says the row in words', () => {
    expect(rosterSentence(roster)).toBe('Took part: Sam Rivera, Former Member, Support Triage. Show everyone')
  })

  it('names three of a big team and counts the rest', () => {
    const team = ['Ada Abara', 'Ben Brandt', 'Cleo Castro', 'Dev Desai', 'Eli Egan', 'Fay Fontaine', 'Gus Grant', 'Hana Hirano', 'Ivo Ilves', 'Jun Jeong', 'Kit Kovac', 'Lia Lund']
      .map(name => profile(name.toLowerCase().replace(' ', '-'), name))
    const big = buildSessionRoster({ ...input, participants: [profile('maya', 'Maya Chen'), ...team], agentParticipants: [] })
    expect(rosterRowEntries(big)).toHaveLength(12)
    // What a screen reader hears on the row's button: three names, not twelve, before "Show everyone".
    expect(rosterSentence(big)).toBe('Took part: Ada Abara, Ben Brandt, Cleo Castro and 9 more. Show everyone')
  })

  it('falls back to the email of a person with no name', () => {
    const unnamed = buildSessionRoster({ ...input, participants: [profile('x', '')], agentParticipants: [] })
    expect(unnamed.tookPart.map(rosterEntryName)).toEqual(['x@example.test'])
  })
})

describe('nameAFewAndCountTheRest', () => {
  it.each([
    { names: ['Ada'], said: 'Ada' },
    { names: ['Ada', 'Ben'], said: 'Ada, Ben' },
    // Three are all named: there is no "and 0 more".
    { names: ['Ada', 'Ben', 'Cleo'], said: 'Ada, Ben, Cleo' },
    { names: ['Ada', 'Ben', 'Cleo', 'Dev'], said: 'Ada, Ben, Cleo and 1 more' },
    { names: ['Ada', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus'], said: 'Ada, Ben, Cleo and 4 more' },
  ])('says $names.length as "$said"', ({ names, said }) => {
    expect(nameAFewAndCountTheRest(names)).toBe(said)
  })
})
