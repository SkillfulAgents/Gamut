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
  /** Mounts of the hooks that fetch member agents and subscribe to the minute clock. */
  memberAgentReads: 0,
  clockSubscriptions: 0,
}))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => state.user }))
vi.mock('@renderer/hooks/use-sessions', () => ({
  useSession: (id: string | null) => { state.sessionReads.push(id); return { data: id ? state.session : undefined } },
}))
vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: () => ({ data: state.members }) }))
vi.mock('@renderer/hooks/use-agent-member-agents', () => ({
  useAgentMemberAgents: () => { state.memberAgentReads++; return state.memberAgents },
}))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))
vi.mock('@renderer/hooks/use-minute-clock', () => ({ useMinuteClock: () => { state.clockSubscriptions++ } }))
vi.mock('@renderer/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@renderer/components/agents/agent-share-popover', () => ({ AgentSharePopover: ({ trigger }: { trigger: React.ReactNode }) => trigger }))

const profile = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue' as const })
const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
const props = { agentSlug: 'revenue', agentName: 'Revenue Analyst', sessionId: 's1' }

/** Their last message: `minutes` ago, as the single-session read gives it. */
const wrote = (messageId: string, minutes: number) => ({ lastMessageId: messageId, lastWroteAt: new Date(Date.now() - minutes * 60_000).toISOString() })

beforeEach(() => {
  navigate.mockClear()
  state.session = {
    id: 's1',
    participants: [
      { ...profile('maya', 'Maya Chen'), ...wrote('m-maya', 1) }, { ...profile('sam', 'Sam Rivera'), ...wrote('m-sam', 5) },
      { ...profile('priya', 'Priya Shah'), ...wrote('m-priya', 180) },
    ],
    agentParticipants: [{ ...triage, ...wrote('m-triage', 60 * 24 * 2) }],
  }
  state.members = [
    { ...profile('maya', 'Maya Chen'), role: 'owner' }, { ...profile('sam', 'Sam Rivera'), role: 'user' },
    { ...profile('priya', 'Priya Shah'), role: 'user' }, { ...profile('nora', 'Nora Patel'), role: 'viewer' },
  ]
  state.memberAgents = []
  state.user = { isAuthMode: true, isAdmin: false, user: { id: 'maya' }, canAdminAgent: () => false, agentMemberCount: () => 4 }
  state.sessionReads = []
  state.memberAgentReads = 0
  state.clockSubscriptions = 0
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
      'MCMaya Chen (you)Last wrote 1m agoowner',
      'SRSam RiveraLast wrote 5m agouser',
      'PSPriya ShahLast wrote 3h agouser',
      'Support TriageLast wrote 2d agoAgent',
    ])
    const hasAccess = within(list).getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).getAllByRole('listitem').map(item => item.textContent)).toEqual(['NPNora PatelHas not written hereviewer'])
  })

  it('goes to a person\'s last message, keeping the rest of the URL, and closes the list', () => {
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    const sam = screen.getByRole('button', { name: 'Sam Rivera. Last wrote 5m ago. Go to their last message' })
    fireEvent.click(sam)

    expect(navigate).toHaveBeenCalledTimes(1)
    const { to, search } = navigate.mock.calls[0]![0] as { to: string; search: (prev: Record<string, unknown>) => unknown }
    // No history entry of its own: Back must not land on the same page.
    expect(navigate.mock.calls[0]![0]).toMatchObject({ replace: true })
    expect(to).toBe('.')
    expect(search({ tab: 'files' })).toEqual({ tab: 'files', message: 'm-sam' })
    expect(screen.queryByTestId('session-presence-list')).toBeNull()
  })

  it('goes to another agent\'s last message too', () => {
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    fireEvent.click(screen.getByTestId('session-presence-jump-agent:triage'))
    const { search } = navigate.mock.calls[0]![0] as { search: (prev: Record<string, unknown>) => unknown }
    expect(search({})).toEqual({ message: 'm-triage' })
  })

  it('offers no jump for someone who has access and never wrote', () => {
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    const hasAccess = screen.getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).queryByRole('button', { name: /Go to their last message/ })).toBeNull()
  })

  it('lists an agent that has access and never wrote under has access', () => {
    state.memberAgents = [{ slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }]
    render(<SessionPresence {...props} />)
    fireEvent.click(row())
    expect(within(screen.getByRole('region', { name: 'Has access' })).getByText('Scout')).toBeVisible()
  })

  it('folds faces past the fifth circle into a count of the faces not drawn', () => {
    state.session!.participants = Array.from({ length: 8 }, (_, i) => profile(`p${i}`, `Person ${i}`))
    state.session!.agentParticipants = []
    render(<SessionPresence {...props} />)
    expect(within(row()).getAllByRole('img', { hidden: true })).toHaveLength(4)
    expect(screen.getByTestId('session-presence-count')).toHaveTextContent('+4')
    expect(row()).toHaveAccessibleName('Took part: Person 0, Person 1, Person 2 and 5 more. Show everyone')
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
    // Not one hook that fetches or ticks is mounted: no session read, no
    // member-agents request (it has no `enabled` flag), no minute clock.
    expect(state.sessionReads).toEqual([])
    expect(state.memberAgentReads).toBe(0)
    expect(state.clockSubscriptions).toBe(0)
  })

  it('reads and keeps time where the row can show', () => {
    render(<SessionPresence {...props} />)
    expect(state.sessionReads).toContain('s1')
    expect(state.memberAgentReads).toBeGreaterThan(0)
    expect(state.clockSubscriptions).toBeGreaterThan(0)
  })
})
