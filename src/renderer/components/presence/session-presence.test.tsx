// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { ApiSession } from '@shared/lib/types/api'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import { AVATAR_FACE_KIND_CLASS } from '@renderer/components/ui/user-avatar-stack'
import { SessionPresence } from './session-presence'

const state = vi.hoisted(() => ({
  session: undefined as Partial<ApiSession> | undefined,
  members: [] as AgentMember[],
  memberAgents: [] as MemberAgent[],
  user: {
    isAuthMode: true, isAdmin: false, user: { id: 'maya' } as { id: string } | null,
    canAdminAgent: (_slug: string): boolean => false, agentMemberCount: (_slug: string): number => 4,
  },
  sessionReads: [] as (string | null)[],
}))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => state.user }))
vi.mock('@renderer/hooks/use-sessions', () => ({
  useSession: (id: string | null) => { state.sessionReads.push(id); return { data: id ? state.session : undefined } },
}))
vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: () => ({ data: state.members }) }))
vi.mock('@renderer/hooks/use-agent-member-agents', () => ({ useAgentMemberAgents: () => state.memberAgents }))
vi.mock('@renderer/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@renderer/components/agents/agent-share-popover', () => ({ AgentSharePopover: ({ trigger }: { trigger: React.ReactNode }) => trigger }))

const profile = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue' as const })
const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
const props = { agentSlug: 'revenue', agentName: 'Revenue Analyst', sessionId: 's1' }

beforeEach(() => {
  state.session = { id: 's1', participants: [profile('maya', 'Maya Chen'), profile('sam', 'Sam Rivera'), profile('priya', 'Priya Shah')], agentParticipants: [triage] }
  state.members = [
    { ...profile('maya', 'Maya Chen'), role: 'owner' }, { ...profile('sam', 'Sam Rivera'), role: 'user' },
    { ...profile('priya', 'Priya Shah'), role: 'user' }, { ...profile('nora', 'Nora Patel'), role: 'viewer' },
  ]
  state.memberAgents = []
  state.user = { isAuthMode: true, isAdmin: false, user: { id: 'maya' }, canAdminAgent: () => false, agentMemberCount: () => 4 }
  state.sessionReads = []
})
afterEach(cleanup)

const row = () => screen.getByTestId('session-presence')

describe('SessionPresence', () => {
  it('draws everyone who took part except the viewer, people and agents, as away', () => {
    render(<SessionPresence {...props} />)
    const faces = within(row()).getAllByRole('img', { hidden: true }).map(face => face.getAttribute('aria-label'))
    expect(faces).toEqual(['Sam Rivera', 'Priya Shah'])
    expect(within(row()).getByLabelText('Sam Rivera')).toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    expect(row().querySelector('[data-agent-face="triage"]')).toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    expect(row().querySelector('[data-agent-face="revenue"]')).toBeNull()
  })

  it('says the row in words for a screen reader', () => {
    render(<SessionPresence {...props} />)
    expect(row()).toHaveAccessibleName('Took part: Sam Rivera, Priya Shah, Support Triage. Show everyone')
  })

  it('opens a list with who took part and who has access', () => {
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    const list = screen.getByTestId('session-presence-list')
    const tookPart = within(list).getByRole('region', { name: 'Took part' })
    expect(within(tookPart).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'MCMaya Chen (you)maya@example.testowner',
      'SRSam Riverasam@example.testuser',
      'PSPriya Shahpriya@example.testuser',
      'Support TriageWrote in this sessionAgent',
    ])
    const hasAccess = within(list).getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).getAllByRole('listitem').map(item => item.textContent)).toEqual(['NPNora PatelHas not written hereviewer'])
  })

  it('lists an agent that has access and never wrote under has access', () => {
    state.memberAgents = [{ slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }]
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    expect(within(screen.getByRole('region', { name: 'Has access' })).getByText('Scout')).toBeVisible()
  })

  it('folds faces past the fifth circle into the count of everyone in the row', () => {
    state.session!.participants = Array.from({ length: 8 }, (_, i) => profile(`p${i}`, `Person ${i}`))
    state.session!.agentParticipants = []
    render(<SessionPresence {...props} />)
    expect(within(row()).getAllByRole('img', { hidden: true })).toHaveLength(4)
    expect(screen.getByTestId('session-presence-count')).toHaveTextContent('8')
  })

  it.each([
    { name: 'owner', isAdmin: false, owns: true, canInvite: true },
    { name: 'admin', isAdmin: true, owns: false, canInvite: true },
    { name: 'member', isAdmin: false, owns: false, canInvite: false },
  ])('offers Invite to an $name: $canInvite', ({ isAdmin, owns, canInvite }) => {
    state.user = { ...state.user, isAdmin, canAdminAgent: () => owns }
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    expect(!!screen.queryByTestId('session-presence-invite')).toBe(canInvite)
  })

  it('draws nothing when only the viewer has written', () => {
    state.session = { id: 's1', participants: [profile('maya', 'Maya Chen')], agentParticipants: [] }
    render(<SessionPresence {...props} />)
    expect(screen.queryByTestId('session-presence')).toBeNull()
  })

  it.each([
    ['outside auth mode', { isAuthMode: false }],
    ['for an agent only one person can open', { agentMemberCount: () => 1 }],
  ])('draws nothing and reads nothing %s', (_name, change) => {
    state.user = { ...state.user, ...change }
    render(<SessionPresence {...props} />)
    expect(screen.queryByTestId('session-presence')).toBeNull()
    expect(state.sessionReads).toEqual([null])
  })
})
