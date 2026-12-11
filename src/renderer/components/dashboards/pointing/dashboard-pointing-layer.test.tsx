// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders as render } from '@renderer/test/test-utils'
import type { DashboardLocated } from '@shared/lib/dashboard-inspect-schema'
import type { DashboardRequestView } from '@shared/lib/dashboard-requests/schema'

const mocks = vi.hoisted(() => ({
  frame: { route: '/' as string | null, boxes: new Map<string, unknown>() },
  asked: [] as unknown[],
  pressInDashboard: [] as Array<() => void>,
  stream: { isCompacting: false, apiRetry: null as null | { attempt: number }, isThinking: false },
  messages: undefined as unknown,
}))

vi.mock('../comments/dashboard-frame', () => ({
  useDashboardAnchorBoxes: (_frame: unknown, anchors: unknown[]) => {
    mocks.asked = anchors
    return mocks.frame
  },
  // Someone pressing inside the dashboard: the test calls what the open cards are listening with.
  useDashboardFramePointerDown: (_frame: unknown, watching: boolean, onPointerDown: () => void) => {
    if (watching) mocks.pressInDashboard.push(onPointerDown)
  },
}))
vi.mock('@renderer/hooks/use-message-stream', () => ({ useMessageStream: () => mocks.stream }))
vi.mock('@renderer/hooks/use-messages', () => ({ useMessages: () => ({ data: mocks.messages }) }))
vi.mock('@renderer/components/ui/app-link', () => ({
  AppLink: ({ children, params, ...rest }: { children: ReactNode; params: { slug: string; sessionId: string } }) => (
    <a href={`/agents/${params.slug}/sessions/${params.sessionId}`} data-testid={(rest as { 'data-testid'?: string })['data-testid']}>{children}</a>
  ),
}))
// The avatar paints on a canvas; what matters here is whose it is and that it is the agent's.
vi.mock('@renderer/components/agents/agent-avatar/agent-avatar', () => ({
  AgentAvatar: ({ agent, state }: { agent: { slug: string }; state: string }) => <span data-testid="agent-avatar" data-agent={agent.slug} data-state={state} />,
}))

import { DashboardPointingLayer } from './dashboard-pointing-layer'

const ANCHOR = { selector: '#chart', fx: 0.25, fy: 0.5, route: '/', tag: 'div#chart', text: 'Weekly bookings' }
const NORA = { id: 'nora', name: 'Nora Patel', avatarColor: 'Green' }
const MAYA = { id: 'maya', name: 'Maya Chen', avatarColor: 'Blue' }

function request(overrides: Partial<DashboardRequestView> = {}): DashboardRequestView {
  return {
    id: 'r1', kind: 'request', status: 'pending', anchor: ANCHOR, body: 'Split each bar by region.', requester: NORA, mine: false,
    decidedBy: null, declineReason: null, sessionId: null, changed: null, createdAt: Date.now() - 120_000, closedAt: null,
    ...overrides,
  }
}

const box = (rect: DashboardLocated['rect'], inView = true) => ({ rect, inView })
function locate(entries: Record<string, { rect: DashboardLocated['rect']; inView: boolean }>, route: string | null = '/') {
  mocks.frame = { route, boxes: new Map(Object.entries(entries).map(([key, value]) => [key, { key, ...value }])) }
}

type Props = ComponentProps<typeof DashboardPointingLayer>
function show(requests: DashboardRequestView[], props: Partial<Props> = {}) {
  const handlers = { onOpenRequest: vi.fn(), onDecide: vi.fn(), onWithdraw: vi.fn() }
  const layer = (listed: DashboardRequestView[], more: Partial<Props>) => (
    <DashboardPointingLayer
      frameRef={{ current: null }}
      frameLoads={0}
      agentSlug="agent-a"
      routeAgentSlug="revenue-analyst"
      agent={{ slug: 'agent-a', name: 'Revenue Analyst', avatar: { color: 'Blue' } as never }}
      requests={listed}
      canDecide={false}
      agentHidden={false}
      openRequestId={null}
      busy={false}
      error={null}
      {...handlers}
      {...more}
    />
  )
  const { rerender } = render(layer(requests, props))
  /** The same layer with other rows or props, as the next read of the list gives it. */
  const again = (listed: DashboardRequestView[], more: Partial<Props> = props) => rerender(layer(listed, more))
  return { ...handlers, again }
}

beforeEach(() => {
  mocks.pressInDashboard = []
  mocks.stream = { isCompacting: false, apiRetry: null, isThinking: false }
  mocks.messages = undefined
  locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
})

describe('where things are drawn', () => {
  it('puts a request\'s pin at its point inside the element\'s box', () => {
    show([request()])
    const pin = screen.getByTestId('dashboard-request-pin')
    expect(pin).toHaveStyle({ left: '200px', top: '250px' })
    expect(pin).toHaveAttribute('data-status', 'pending')
    expect(pin).toHaveAccessibleName('Nora Patel’s request: waiting for approval')
    expect(mocks.asked).toEqual([{ key: 'anchor:r1', selector: '#chart', fx: 0.25, fy: 0.5 }])
  })

  it.each([
    ['is scrolled out of view', () => locate({ 'anchor:r1': box({ x: 100, y: 900, width: 400, height: 100 }, false) })],
    ['cannot be found', () => locate({})],
    ['is on another page of the dashboard', () => locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) }, '/settings')],
    ['has not been located yet', () => locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) }, null)],
  ])('draws nothing for an element that %s', (_name, arrange) => {
    arrange()
    show([request({ status: 'approved', sessionId: 's1', decidedBy: MAYA })], { openRequestId: 'r1' })
    expect(screen.queryByTestId('dashboard-request-pin')).toBeNull()
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
    expect(screen.queryByTestId('dashboard-request-card')).toBeNull()
  })

  it('never takes a click from the dashboard: only its own controls take the pointer', () => {
    show([request()])
    expect(screen.getByTestId('dashboard-pointing-layer')).toHaveClass('dashboard-point-layer')
    // dashboard-pointing.css: `.dashboard-point-layer { pointer-events: none }`, and `auto` only on its buttons, links and cards.
  })
})

describe('the agent', () => {
  const working = request({ kind: 'comment', status: 'approved', sessionId: 's1', body: '', requester: MAYA, decidedBy: MAYA })

  it('is shown at the element of a comment while its session works, as an agent, with what the session says it is doing', async () => {
    mocks.messages = [{ type: 'assistant', toolCalls: [{ name: 'TodoWrite', input: { todos: [
      { content: 'Read the chart code', status: 'completed', activeForm: 'Reading the chart code' },
      { content: 'Split the bars', status: 'in_progress', activeForm: 'Splitting the bars' },
      { content: 'Check the totals', status: 'pending', activeForm: 'Checking the totals' },
    ] } }] }]
    show([working])
    const agent = screen.getByTestId('dashboard-point-agent')
    expect(agent).toHaveStyle({ left: '200px', top: '250px' })
    expect(agent).toHaveAttribute('data-session-id', 's1')
    expect(agent).not.toHaveClass('dashboard-point-agent-beside-pin')
    // Its own avatar and the word "Agent": never a person's face or color.
    expect(screen.getByTestId('agent-avatar')).toHaveAttribute('data-agent', 'agent-a')
    expect(screen.getByTestId('agent-avatar')).toHaveAttribute('data-state', 'working')
    const status = screen.getByTestId('dashboard-point-agent-status')
    expect(status).toHaveTextContent('Agent')
    expect(status).toHaveTextContent('Splitting the bars')
    expect(status).toHaveAccessibleName('Revenue Analyst (agent) is working here: Splitting the bars')
    // A comment has no pin: the person who can instruct the agent did not ask anyone.
    expect(screen.queryByTestId('dashboard-request-pin')).toBeNull()

    expect(screen.queryByTestId('dashboard-point-agent-steps')).toBeNull()
    await userEvent.setup().click(status)
    const steps = screen.getByTestId('dashboard-point-agent-steps')
    expect(steps).toHaveTextContent('Read the chart code')
    expect(steps).toHaveTextContent('Split the bars')
    expect(steps).toHaveTextContent('Check the totals')
    expect(screen.getByTestId('dashboard-point-session-link')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s1')
  })

  it('says so when the session has listed no steps, and shows the session\'s own status words', async () => {
    mocks.stream = { isCompacting: false, apiRetry: null, isThinking: true }
    show([working])
    expect(screen.getByTestId('dashboard-point-agent-status')).toHaveTextContent('Thinking...')
    await userEvent.setup().click(screen.getByTestId('dashboard-point-agent-status'))
    expect(screen.getByTestId('dashboard-point-agent-steps')).toHaveTextContent('It has not listed its steps.')
  })

  it('stands beside the pin of the request it is working on', () => {
    show([request({ status: 'approved', sessionId: 's1', decidedBy: MAYA })])
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAttribute('data-status', 'approved')
    expect(screen.getByTestId('dashboard-point-agent')).toHaveClass('dashboard-point-agent-beside-pin')
  })

  it('is not shown for work that is waiting, over, or has no session', () => {
    show([request(), request({ id: 'r2', status: 'done', sessionId: 's2' }), request({ id: 'r3', status: 'approved', sessionId: null })])
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
  })

  it('outlines what it changed, on whichever page has the element, with its line on a click', async () => {
    locate({ 'mark:m1': box({ x: 40, y: 60, width: 300, height: 120 }) }, '/another-page')
    show([request({ id: 'm1', kind: 'mark', status: 'done', anchor: null, requester: null, body: '', sessionId: 's9', changed: { selector: '#chart', note: 'Each bar is now split by region.', at: Date.now() - 3 * 60 * 60 * 1000 } })])
    expect(mocks.asked).toEqual([{ key: 'mark:m1', selector: '#chart', fx: 0.5, fy: 0.5 }])
    expect(screen.getByTestId('dashboard-point-changed')).toHaveStyle({ left: '32px', top: '52px', width: '316px', height: '136px' })
    const tag = screen.getByTestId('dashboard-point-changed-tag')
    expect(tag).toHaveTextContent('Agent')
    expect(tag).toHaveTextContent('changed this · 3h')
    await userEvent.setup().click(tag)
    expect(screen.getByTestId('dashboard-point-changed-card')).toHaveTextContent('Each bar is now split by region.')
    expect(screen.getByTestId('dashboard-point-session-link')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s9')
  })

  it('is hidden by the local switch, at its work and on what it changed, while requests stay', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([request({ status: 'approved', sessionId: 's1', changed: { selector: '#chart', note: 'n', at: Date.now() } })], { agentHidden: true })
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
    expect(screen.getByTestId('dashboard-request-pin')).toBeInTheDocument()
    // Nothing of the agent's is asked of the page either.
    expect(mocks.asked).toEqual([{ key: 'anchor:r1', selector: '#chart', fx: 0.25, fy: 0.5 }])
  })
})

describe('a request\'s card', () => {
  it('opens and closes from its pin', async () => {
    const user = userEvent.setup()
    const { onOpenRequest } = show([request()])
    expect(screen.queryByTestId('dashboard-request-card')).toBeNull()
    await user.click(screen.getByTestId('dashboard-request-pin'))
    expect(onOpenRequest).toHaveBeenCalledWith('r1')
  })

  it('gives the Owner the request card with Decline and Approve', async () => {
    const user = userEvent.setup()
    const { onDecide } = show([request()], { canDecide: true, openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Nora Patel requests a change')
    expect(card).toHaveTextContent('On Weekly bookings · 2m ago · Viewer')
    expect(card).toHaveTextContent('Split each bar by region.')
    await user.click(screen.getByTestId('dashboard-request-allow-once-btn'))
    expect(onDecide).toHaveBeenLastCalledWith('r1', { decision: 'approve' })
    await user.click(screen.getByTestId('dashboard-request-deny-btn'))
    expect(onDecide).toHaveBeenLastCalledWith('r1', { decision: 'decline' })
    await user.click(screen.getByTestId('dashboard-request-deny-btn-chevron'))
    await user.type(await screen.findByTestId('dashboard-request-deny-btn-reason-input'), 'Regions are on the next page{Enter}')
    expect(onDecide).toHaveBeenLastCalledWith('r1', { decision: 'decline', reason: 'Regions are on the next page' })
  })

  it('holds the Owner\'s buttons while a decision is on its way, and shows why one failed', () => {
    show([request()], { canDecide: true, openRequestId: 'r1', busy: true, error: 'This request was already decided' })
    expect(screen.getByTestId('dashboard-request-allow-once-btn')).toBeDisabled()
    expect(screen.getByTestId('dashboard-request-deny-btn')).toBeDisabled()
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent('This request was already decided')
  })

  it('gives the Viewer who asked a waiting card they can withdraw, and nothing to decide with', async () => {
    const { onWithdraw } = show([request({ mine: true })], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Your request')
    expect(card).toHaveTextContent('Waiting for approval')
    expect(card).toHaveTextContent('The owner of Revenue Analyst approves it first.')
    expect(screen.queryByTestId('dashboard-request-allow-once-btn')).toBeNull()
    expect(screen.queryByTestId('dashboard-request-deny-btn')).toBeNull()
    await userEvent.setup().click(screen.getByTestId('dashboard-request-withdraw-btn'))
    expect(onWithdraw).toHaveBeenCalledWith('r1')
  })

  it('lets another Viewer read a waiting request, not act on it', () => {
    show([request()], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Nora Patel requests a change')
    expect(card).toHaveTextContent('Split each bar by region.')
    expect(screen.queryByTestId('dashboard-request-withdraw-btn')).toBeNull()
    expect(screen.queryByTestId('dashboard-request-allow-once-btn')).toBeNull()
  })

  it('says who approved it and links to the session while the agent works', () => {
    show([request({ status: 'approved', sessionId: 's1', decidedBy: MAYA, mine: true })], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveAttribute('data-status', 'approved')
    expect(card).toHaveTextContent('Approved by Maya Chen. Revenue Analyst is working on it.')
    expect(card.querySelector('a')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s1')
  })

  it('shows a declined request with who declined it and why', () => {
    show([request({ status: 'declined', decidedBy: MAYA, declineReason: 'Regions are on the next page', mine: true, closedAt: Date.now() })], { openRequestId: 'r1' })
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAttribute('data-status', 'declined')
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Declined by Maya Chen')
    expect(card).toHaveTextContent('Regions are on the next page')
    expect(card.querySelector('a')).toBeNull()
  })

  it('shows a done request with who asked, who approved and what the agent says it changed', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: { selector: '#chart', note: 'Each bar is now split by region.', at: Date.now() } })], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Done')
    expect(card).toHaveTextContent('Requested by Nora Patel · approved by Maya Chen')
    expect(card).toHaveTextContent('Each bar is now split by region.')
    expect(card.querySelector('a')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s1')
    // The turn is over: the agent is no longer at the element.
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
  })

  const finishedMark = () => request({ id: 'm1', kind: 'mark', status: 'done', anchor: null, requester: null, body: '', sessionId: 's9', changed: { selector: '#chart', note: 'Split by region.', at: Date.now() } })

  it('says when the person starts and stops reading a finished change', () => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const onHold = vi.fn()
    show([finishedMark()], { onHold })
    expect(screen.getByTestId('dashboard-point-changed')).toHaveClass('dashboard-point-leaving')
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    expect(onHold).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    expect(onHold).toHaveBeenLastCalledWith(false)
    fireEvent.pointerEnter(screen.getByTestId('dashboard-point-changed-tag'))
    expect(onHold).toHaveBeenLastCalledWith(true)
    fireEvent.pointerLeave(screen.getByTestId('dashboard-point-changed-tag'))
    expect(onHold).toHaveBeenLastCalledWith(false)
  })

  it.each([
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ['a click elsewhere', () => fireEvent.pointerDown(document.body)],
    ['a press inside the dashboard, which the page reports', () => act(() => mocks.pressInDashboard.at(-1)?.())],
  ])('closes a change\'s card on %s, so it does not hold the outline by accident', (_name, leave) => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const onHold = vi.fn()
    show([finishedMark()], { onHold })
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
    leave()
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
    expect(onHold).toHaveBeenLastCalledWith(false)
  })

  it('says what finished work is drawn: nothing while its element is not found, never work still going', () => {
    const onFinishedDrawn = vi.fn()
    const mark = finishedMark()
    locate({})
    show([mark], { onFinishedDrawn })
    expect(onFinishedDrawn).toHaveBeenLastCalledWith({ through: 0, key: '' })

    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:m2': box({ x: 0, y: 0, width: 10, height: 10 }), 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const drawn = vi.fn()
    show([
      mark,
      request({ id: 'm2', kind: 'mark', status: 'approved', anchor: null, requester: null, sessionId: 's2', changed: { selector: '#b', note: 'n', at: Date.now() + 60_000 } }),
      request({ status: 'done', sessionId: 's1', closedAt: (mark.changed?.at ?? 0) + 5, changed: null }),
    ], { onFinishedDrawn: drawn })
    // The done request's pin is the latest finished thing on screen; the mark still going does not count.
    expect(drawn).toHaveBeenLastCalledWith({ through: (mark.changed?.at ?? 0) + 5, key: 'm1 r1' })
  })

  it('holds for a done request\'s card only while the card is on screen', () => {
    const done = request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: null })
    const offPage = vi.fn()
    locate({})
    show([done], { openRequestId: 'r1', onHold: offPage })
    expect(screen.queryByTestId('dashboard-request-card')).toBeNull()
    expect(offPage).not.toHaveBeenCalledWith(true)

    const onPage = vi.fn()
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([done], { openRequestId: 'r1', onHold: onPage })
    expect(onPage).toHaveBeenLastCalledWith(true)
  })

  it('draws the element the agent is working on with an outline until it says what it changed', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([request({ status: 'approved', sessionId: 's1' })])
    expect(screen.getByTestId('dashboard-point-working')).toBeInTheDocument()
  })

  it('keeps a change\'s card open when the window loses focus: looking at another app is not letting go of it', () => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([finishedMark()])
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    fireEvent.blur(window)
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
  })

  it.each([
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ['a press elsewhere in the app', () => fireEvent.pointerDown(document.body)],
    ['a press inside the dashboard', () => act(() => mocks.pressInDashboard.at(-1)?.())],
  ])('closes a request\'s card on %s', (_name, leave) => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const { onOpenRequest } = show([request()], { openRequestId: 'r1' })
    leave()
    expect(onOpenRequest).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('does not close a request\'s card on a press in the card or on a pin, whose own click decides', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const { onOpenRequest } = show([request()], { openRequestId: 'r1' })
    fireEvent.pointerDown(screen.getByTestId('dashboard-request-card'))
    fireEvent.pointerDown(screen.getByTestId('dashboard-request-pin'))
    expect(onOpenRequest).not.toHaveBeenCalled()
  })

  it('keeps a change\'s card open when the turn ends, and through a refresh of the frame that loses the element for a moment', () => {
    const at = { 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) }
    locate(at)
    const going = { ...finishedMark(), status: 'approved' as const, closedAt: null }
    const { again } = show([going], { showing: 0 })
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    const outline = screen.getByTestId('dashboard-point-changed')

    // The turn ends: the same element, its card still open.
    again([finishedMark()], { showing: 0, leaving: false })
    expect(screen.getByTestId('dashboard-point-changed')).toBe(outline)
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()

    // The frame refreshes and the new page has not drawn the element yet: nothing to outline.
    locate({})
    again([finishedMark()], { showing: 0, leaving: false })
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
    // It has: the outline is back with its card open, as the person left it.
    locate(at)
    again([finishedMark()], { showing: 0, leaving: false })
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()

    // Escape closes it even in the moment the outline is off the screen.
    locate({})
    again([finishedMark()], { showing: 0, leaving: false })
    fireEvent.keyDown(document, { key: 'Escape' })
    locate(at)
    again([finishedMark()], { showing: 0, leaving: false })
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
  })

  it('starts every fade in progress over when the few seconds start again, without drawing anything anew', () => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const { again } = show([finishedMark()], { showing: 0 })
    const outline = screen.getByTestId('dashboard-point-changed')
    const fade = { currentTime: 2500 }
    outline.getAnimations = () => [fade as unknown as Animation]
    again([finishedMark()], { showing: 1 })
    expect(screen.getByTestId('dashboard-point-changed')).toBe(outline)
    expect(fade.currentTime).toBe(0)
  })

  it('counts a finished outline as shown only while some of it is inside the frame', () => {
    const frame = { clientWidth: 800, clientHeight: 600 } as HTMLIFrameElement
    const onFinishedDrawn = vi.fn()
    locate({ 'mark:m1': box({ x: 100, y: 900, width: 400, height: 100 }) })
    const { again } = show([finishedMark()], { frameRef: { current: frame }, onFinishedDrawn })
    // Below the fold: the page can find it, but nobody is looking at it.
    expect(onFinishedDrawn).toHaveBeenLastCalledWith({ through: 0, key: '' })
    locate({ 'mark:m1': box({ x: 100, y: 550, width: 400, height: 100 }) })
    again([finishedMark()], { frameRef: { current: frame }, onFinishedDrawn })
    expect(onFinishedDrawn).toHaveBeenLastCalledWith({ through: expect.any(Number), key: 'm1' })
  })

  it('does not draw the outline of a change this person was already shown, though its request is listed for an open card', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const done = request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: { selector: '#chart', note: 'Split by region.', at: Date.now() } })
    show([done], { openRequestId: 'r1', alreadySeen: () => true })
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent('Split by region.')
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
  })

  it('leaves Escape to a popover that is open, and takes it once that popover has closed, even while it is still in the document', () => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([finishedMark()])
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    const popover = document.createElement('div')
    popover.setAttribute('role', 'dialog')
    popover.setAttribute('data-state', 'open')
    document.body.appendChild(popover)
    // As a popover does: it handles the key itself, closes at once, and goes on preventing the default.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      popover.setAttribute('data-state', 'closed')
    }
    document.addEventListener('keydown', dismiss, true)
    try {
      fireEvent.keyDown(document, { key: 'Escape' })
      // The popover took it: closed, with the card still open under it.
      expect(popover).toHaveAttribute('data-state', 'closed')
      expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
    } finally {
      document.removeEventListener('keydown', dismiss, true)
      popover.remove()
    }
  })

  it('forgets which change\'s card was open once that change is no longer drawn, so a later mark on the row does not open by itself', () => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const { again } = show([finishedMark()])
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    again([finishedMark()], { alreadySeen: () => true })
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
    again([finishedMark()], {})
    expect(screen.getByTestId('dashboard-point-changed')).toBeInTheDocument()
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
  })

  it('does not ease out finished work that is being held', () => {
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([finishedMark()], { leaving: false })
    expect(screen.getByTestId('dashboard-point-changed')).not.toHaveClass('dashboard-point-leaving')
  })

  it('does not call a request done when its work ended with nothing marked', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: null })], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Ended with no change marked')
    expect(card).not.toHaveTextContent('Done')
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAccessibleName('Nora Patel’s request: ended with no change marked')
    expect(card.querySelector('a')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s1')
  })
})
