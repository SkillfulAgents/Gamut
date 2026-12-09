// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AVATAR_FACE_KIND_CLASS } from '@renderer/components/ui/user-avatar-stack'
import { RelatedSessions, type SessionItem } from './related-sessions'

vi.mock('@renderer/router/use-route-location', () => ({ useRouteLocation: () => ({}) }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('./session-context-menu', () => ({ SessionContextMenu: ({ children }: { children: unknown }) => children }))

afterEach(cleanup)

const sessions: SessionItem[] = Array.from({ length: 11 }, (_, i) => ({
  id: `${i + 1}`, name: `Chat ${i + 1}`, createdAt: new Date(Date.UTC(2026, 9, 27, 12 - i)).toISOString(),
}))
const formatDate = (date: string) => date
const rows = () => screen.queryAllByText(/^(Chat|Waiting) /).map((row) => row.textContent)

describe('RelatedSessions', () => {
  it('sorts before capping the preview and keeps waiting first when expanded', () => {
    const all = [...sessions, { id: 'waiting', name: 'Waiting run', createdAt: '2026-10-01', isAwaitingInput: true }]
    const { rerender } = render(<RelatedSessions sessions={all} formatDate={formatDate} awaitingFirst limit={3} pageSize={3} />)
    expect(rows()).toEqual(['Waiting run', 'Chat 1', 'Chat 2'])
    expect(screen.queryByText(/^Page /)).toBeNull()
    rerender(<RelatedSessions sessions={all} formatDate={formatDate} awaitingFirst pageSize={5} />)
    expect(rows()).toEqual(['Waiting run', 'Chat 1', 'Chat 2', 'Chat 3', 'Chat 4'])
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument()
  })

  it('clamps the page when the last page is removed and resets on a page-size change', async () => {
    const { rerender } = render(<RelatedSessions sessions={sessions} formatDate={formatDate} pageSize={5} />)
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(rows()).toEqual(['Chat 11'])
    rerender(<RelatedSessions sessions={sessions.slice(0, 10)} formatDate={formatDate} pageSize={5} />)
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument()
    expect(rows()).toEqual(['Chat 6', 'Chat 7', 'Chat 8', 'Chat 9', 'Chat 10'])
    rerender(<RelatedSessions sessions={sessions} formatDate={formatDate} pageSize={3} limit={3} />)
    expect(rows()).toEqual(['Chat 1', 'Chat 2', 'Chat 3'])
    expect(screen.queryByText(/^Page /)).toBeNull()
  })

  it('resets on external search or sort changes while retaining normal activity order by default', async () => {
    const all = sessions.map((session, index) => ({ ...session, isAwaitingInput: index === 10 }))
    const { rerender } = render(<RelatedSessions sessions={all} formatDate={formatDate} pageSize={5} />)
    expect(rows()).toEqual(['Chat 1', 'Chat 2', 'Chat 3', 'Chat 4', 'Chat 5'])
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    rerender(<RelatedSessions sessions={all} formatDate={formatDate} pageSize={5} sortOrder="oldest" />)
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument()
    expect(rows()[0]).toBe('Chat 11')
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    rerender(<RelatedSessions sessions={all} formatDate={formatDate} pageSize={5} searchQuery="Chat 1" />)
    // Search highlights split the name into spans; assert the accessible row names.
    expect(screen.getAllByRole('button', { name: /Chat / })).toHaveLength(3)
    expect(screen.queryByText(/^Page /)).toBeNull()
  })

  const ann = { id: 'u1', name: 'Ann Lee' }
  const bob = { id: 'u2', name: 'Bob Roy' }
  const cy = { id: 'u3', name: 'Cy Park' }
  const shared: SessionItem[] = [
    { id: 'a', name: 'Chat A', createdAt: '2026-10-02', participants: [ann, bob] },
    { id: 'b', name: 'Chat B', createdAt: '2026-10-01' },
  ]
  /** A row's faces, in the order drawn, with whether each is faded. */
  const drawn = (sessionId: string) => [...screen.getByTestId(`session-participants-${sessionId}`).querySelectorAll('[role="img"]')]
    .map(face => [face.getAttribute('aria-label'), face.classList.contains(AVATAR_FACE_KIND_CLASS.away)])

  it('draws who wrote only when asked, in order and faded while nobody is here, and names them', () => {
    const { rerender } = render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" />)
    expect(screen.queryByTestId('session-participants-a')).toBeNull()

    rerender(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" showParticipants />)
    expect(screen.getByTestId('session-participants-a')).toHaveAttribute('title', 'Took part: Ann Lee, Bob Roy')
    // Nobody is in the session: everyone who wrote is away, as in the session's header.
    expect(drawn('a')).toEqual([['Ann Lee', true], ['Bob Roy', true]])
    expect(screen.getByRole('button', { name: /Chat A.*, Took part: Ann Lee, Bob Roy/ })).toBeInTheDocument()
    expect(screen.queryByTestId('session-participants-b')).toBeNull()
  })

  it('draws who has the session open now first and in full color, once, whether or not they wrote', () => {
    const here = new Map([['a', [bob, cy]], ['b', [cy]], ['not-on-this-page', [ann]]])
    render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" showParticipants peopleHereBySession={here} />)
    // Bob wrote and is here: drawn once, as here. Cy never wrote.
    expect(drawn('a')).toEqual([['Bob Roy', false], ['Cy Park', false], ['Ann Lee', true]])
    expect(screen.getByTestId('session-participants-a')).toHaveAttribute('title', 'Here now: Bob Roy, Cy Park. Took part: Ann Lee')
    // A session nobody wrote in still shows who is in it.
    expect(drawn('b')).toEqual([['Cy Park', false]])
    expect(screen.getByRole('button', { name: /Chat B.*, Here now: Cy Park/ })).toBeInTheDocument()
  })

  it('draws nobody as here when faces are not asked for', () => {
    render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" peopleHereBySession={new Map([['a', [cy]]])} />)
    expect(screen.queryByTestId('session-participants-a')).toBeNull()
  })
})
