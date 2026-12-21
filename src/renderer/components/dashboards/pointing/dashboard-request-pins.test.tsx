// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders as render } from '@renderer/test/test-utils'
import type { DashboardLocated } from '@shared/lib/dashboard-inspect-schema'
import type { DashboardWorkView } from '@shared/lib/dashboard-work/schema'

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

const ANCHOR = { selector: '#chart', fx: 0.25, fy: 0.5, route: '/', text: 'Weekly bookings' }
const NORA = { id: 'nora', name: 'Nora Patel', avatarColor: 'Green' }
const MAYA = { id: 'maya', name: 'Maya Chen', avatarColor: 'Blue' }

function request(overrides: Partial<DashboardWorkView> = {}): DashboardWorkView {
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
function show(work: DashboardWorkView[], props: Partial<Props> = {}) {
  const handlers = { onRequestOpenChange: vi.fn(), onDecide: vi.fn(), onWithdraw: vi.fn() }
  const layer = (listed: DashboardWorkView[], more: Partial<Props>) => (
    <DashboardPointingLayer
      frameRef={{ current: null }}
      frameLoads={0}
      agentSlug="agent-a"
      routeAgentSlug="revenue-analyst"
      agent={{ slug: 'agent-a', name: 'Revenue Analyst', avatar: { color: 'Blue' } as never }}
      work={listed}
      canDecide={false}
      agentHidden={false}
      openRequestId={null}
      busy={false}
      error={null}
      leaving
      onHold={() => {}}
      showing={0}
      alreadySeen={() => false}
      onFinishedDrawn={() => {}}
      {...handlers}
      {...more}
    />
  )
  const { rerender } = render(layer(work, props))
  /** The same layer with other rows or props, as the next read of the list gives it. */
  const again = (listed: DashboardWorkView[], more: Partial<Props> = props) => rerender(layer(listed, more))
  return { ...handlers, again }
}

/** Radix starts listening for a press outside a popover a moment after it opens, so the press that opened it is not one. */
const opened = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

/** A press and its click, as a mouse makes them: Radix lets go of a popover on the click of a press outside it. */
function press(element: Element) {
  fireEvent.pointerDown(element)
  fireEvent.click(element)
}

/** The three ways a card over the dashboard is let go of. */
const WAYS_TO_LEAVE: Array<[string, () => void]> = [
  ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
  ['a press elsewhere in the app', () => press(document.body)],
  ['a press inside the dashboard, which the page reports', () => act(() => mocks.pressInDashboard.at(-1)?.())],
]

beforeEach(() => {
  mocks.pressInDashboard = []
  mocks.stream = { isCompacting: false, apiRetry: null, isThinking: false }
  mocks.messages = undefined
  locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
})

describe('a request\'s pin', () => {
  it('is put at its point inside the element\'s box', () => {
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
  ])('is not drawn for an element that %s, nor is the agent working on it', (_name, arrange) => {
    arrange()
    show([request({ status: 'approved', sessionId: 's1', decidedBy: MAYA })])
    expect(screen.queryByTestId('dashboard-request-pin')).toBeNull()
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
    expect(screen.queryByTestId('dashboard-request-card')).toBeNull()
  })

  it('is not drawn for a comment: the person who can instruct the agent did not ask anyone', () => {
    show([request({ kind: 'comment', status: 'approved', sessionId: 's1', body: '', requester: MAYA, decidedBy: MAYA })])
    expect(screen.queryByTestId('dashboard-request-pin')).toBeNull()
    expect(screen.getByTestId('dashboard-point-agent')).not.toHaveClass('dashboard-point-agent-beside-pin')
  })

  it('has the agent standing beside it while the agent works on the request', () => {
    show([request({ status: 'approved', sessionId: 's1', decidedBy: MAYA })])
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAttribute('data-status', 'approved')
    expect(screen.getByTestId('dashboard-point-agent')).toHaveClass('dashboard-point-agent-beside-pin')
  })

  it('has no agent beside it while the request waits, is over, or has no session yet', () => {
    show([request(), request({ id: 'r2', status: 'done', sessionId: 's2' }), request({ id: 'r3', status: 'approved', sessionId: null })])
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
  })

  it('stays when the local switch hides the agent', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([request({ status: 'approved', sessionId: 's1', changed: { selector: '#chart', note: 'n', at: Date.now() } })], { agentHidden: true })
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
    expect(screen.getByTestId('dashboard-request-pin')).toBeInTheDocument()
    // Nothing of the agent's is asked of the page either.
    expect(mocks.asked).toEqual([{ key: 'anchor:r1', selector: '#chart', fx: 0.25, fy: 0.5 }])
  })

  it('counts as finished work on screen once its request is done', () => {
    const at = Date.now()
    locate({ 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }), 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const onFinishedDrawn = vi.fn()
    show([
      request({ id: 'm1', kind: 'mark', status: 'done', anchor: null, requester: null, body: '', sessionId: 's9', changed: { selector: '#chart', note: 'Split by region.', at } }),
      request({ status: 'done', sessionId: 's1', closedAt: at + 5, changed: null }),
    ], { onFinishedDrawn })
    // The done request's pin is the latest finished thing on screen.
    expect(onFinishedDrawn).toHaveBeenLastCalledWith({ through: at + 5, key: 'm1 r1' })
  })

  it('says whose request a change was made for on the change\'s card', async () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([request({ status: 'approved', sessionId: 's1', decidedBy: MAYA, changed: { selector: '#chart', note: 'Split by region.', at: Date.now() } })])
    await userEvent.setup().click(screen.getByTestId('dashboard-point-changed-tag'))
    expect(screen.getByTestId('dashboard-point-changed-card')).toHaveTextContent('For Nora Patel’s request.')
  })
})

describe('a request\'s card', () => {
  it('opens and closes from its pin', async () => {
    const user = userEvent.setup()
    const { onRequestOpenChange, again } = show([request()])
    expect(screen.queryByTestId('dashboard-request-card')).toBeNull()
    await user.click(screen.getByTestId('dashboard-request-pin'))
    expect(onRequestOpenChange).toHaveBeenLastCalledWith('r1', true)

    again([request()], { openRequestId: 'r1' })
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAttribute('aria-expanded', 'true')
    await user.click(screen.getByTestId('dashboard-request-pin'))
    expect(onRequestOpenChange).toHaveBeenLastCalledWith('r1', false)
    // The pin's own click decided: the press before it did not close the card for that click to open again.
    expect(onRequestOpenChange).toHaveBeenCalledTimes(2)
  })

  it('opens another request from its pin while one is open, and says which one was let go of', async () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }), 'anchor:r2': box({ x: 100, y: 400, width: 400, height: 100 }) })
    const { onRequestOpenChange } = show([request(), request({ id: 'r2' })], { openRequestId: 'r1' })
    await opened()
    press(screen.getAllByTestId('dashboard-request-pin')[1])
    // In whichever order the two are told, the second is the one left open: the close names the first.
    expect(onRequestOpenChange.mock.calls).toEqual(expect.arrayContaining([['r2', true], ['r1', false]]))
    expect(onRequestOpenChange).toHaveBeenCalledTimes(2)
  })

  it('is drawn inside the layer, so it is hidden with the layer while the dashboard is captured for a comment', () => {
    show([request()], { openRequestId: 'r1' })
    // globals.css: `[data-capturing-dashboard] .dashboard-point-layer`. A Viewer's words must not reach the agent in a screenshot.
    expect(screen.getByTestId('dashboard-pointing-layer')).toContainElement(screen.getByTestId('dashboard-request-card'))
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

  // The agent is given the page on approval, so the person approving is shown it.
  it('shows the Owner which page of the dashboard a request is on, in full on hover, and says nothing of the first page', () => {
    const route = `/reports/emea?${'quarter=q3&'.repeat(15)}tab=2`
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) }, route)
    const { again } = show([request({ anchor: { ...ANCHOR, route } })], { canDecide: true, openRequestId: 'r1' })
    const page = screen.getByTestId('dashboard-request-page')
    expect(page).toHaveTextContent(route)
    expect(page).toHaveAttribute('title', route)
    // One line, cut by the stylesheet (`.dashboard-point-page`), never by dropping characters the agent is given.
    expect(page).toHaveClass('dashboard-point-page')
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent(`On Weekly bookings · page ${route} · 2m ago · Viewer`)

    // An element with no words of its own still has its page.
    again([request({ anchor: { ...ANCHOR, route, text: '' } })])
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent(`page ${route} · 2m ago · Viewer`)
    expect(screen.getByTestId('dashboard-request-card')).not.toHaveTextContent('On ')

    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    again([request()])
    expect(screen.queryByTestId('dashboard-request-page')).toBeNull()
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent('On Weekly bookings · 2m ago · Viewer')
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
    show([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: { selector: '#chart', note: 'Each bar is now split by region.', at: Date.now() } })], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Done')
    expect(card).toHaveTextContent('Requested by Nora Patel · approved by Maya Chen')
    expect(card).toHaveTextContent('Each bar is now split by region.')
    expect(card.querySelector('a')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s1')
    // The turn is over: the agent is no longer at the element.
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
  })

  it('does not call a request done when its work ended with nothing marked', () => {
    show([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: null })], { openRequestId: 'r1' })
    const card = screen.getByTestId('dashboard-request-card')
    expect(card).toHaveTextContent('Ended with no change marked')
    expect(card).not.toHaveTextContent('Done')
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAccessibleName('Nora Patel’s request: ended with no change marked')
    expect(card.querySelector('a')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s1')
  })

  it('does not draw the outline of a change this person was already shown, though its request is listed for an open card', () => {
    locate({ 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:r1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    const done = request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now(), changed: { selector: '#chart', note: 'Split by region.', at: Date.now() } })
    show([done], { openRequestId: 'r1', alreadySeen: () => true })
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent('Split by region.')
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
  })

  it.each(WAYS_TO_LEAVE)('closes on %s', async (_name, leave) => {
    const { onRequestOpenChange } = show([request()], { openRequestId: 'r1' })
    await opened()
    leave()
    expect(onRequestOpenChange).toHaveBeenCalledExactlyOnceWith('r1', false)
  })

  it('does not close on a press in the card', async () => {
    const { onRequestOpenChange } = show([request()], { openRequestId: 'r1' })
    await opened()
    press(screen.getByTestId('dashboard-request-card'))
    expect(onRequestOpenChange).not.toHaveBeenCalled()
  })

  it('leaves Escape to the decline reason\'s popover while that is open, and takes the next one', async () => {
    const user = userEvent.setup()
    const { onRequestOpenChange } = show([request()], { canDecide: true, openRequestId: 'r1' })
    await user.click(screen.getByTestId('dashboard-request-deny-btn-chevron'))
    expect(await screen.findByTestId('dashboard-request-deny-btn-reason-input')).toBeInTheDocument()
    // A press inside the reason's popover is a press in the card: it was opened from it.
    press(screen.getByTestId('dashboard-request-deny-btn-reason-input'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('dashboard-request-deny-btn-reason-input')).toBeNull()
    expect(onRequestOpenChange).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onRequestOpenChange).toHaveBeenCalledExactlyOnceWith('r1', false)
  })

  it('holds finished work while a done request\'s card is open, and not for one still waiting', () => {
    const onHold = vi.fn()
    const { again } = show([request()], { openRequestId: 'r1', onHold })
    expect(onHold).not.toHaveBeenCalledWith(true)
    again([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now() })], { openRequestId: 'r1', onHold })
    expect(onHold).toHaveBeenLastCalledWith(true)
    again([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now() })], { openRequestId: null, onHold })
    expect(onHold).toHaveBeenLastCalledWith(false)
  })
})

describe('a request opened with no pin to sit beside', () => {
  const NOT_IN_VIEW = 'Not in view right now'
  const IN_VIEW = { 'anchor:r1': box({ x: 100, y: 200, width: 400, height: 100 }) }

  it.each([
    ['is scrolled out of view', NOT_IN_VIEW, () => locate({ 'anchor:r1': box({ x: 100, y: 900, width: 400, height: 100 }, false) })],
    ['cannot be found', NOT_IN_VIEW, () => locate({})],
    ['has not been located yet', NOT_IN_VIEW, () => locate({}, null)],
    ['is on another page of the dashboard', 'On another page of this dashboard', () => locate(IN_VIEW, '/settings')],
  ])('shows its card docked at the frame\'s edge when its element %s, and says why', (_name, why, arrange) => {
    arrange()
    show([request()], { openRequestId: 'r1' })
    expect(screen.queryByTestId('dashboard-request-pin')).toBeNull()
    const docked = screen.getByTestId('dashboard-request-docked')
    expect(docked).toContainElement(screen.getByTestId('dashboard-request-card'))
    expect(docked).toHaveAccessibleName('Nora Patel’s request: waiting for approval')
    expect(screen.getByTestId('dashboard-request-docked-why')).toHaveTextContent(why)
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent('Split each bar by region.')
  })

  it('docks only the request that was opened: nothing is shown for the others', () => {
    locate({})
    show([request(), request({ id: 'r2', body: 'Another one.' })], { openRequestId: 'r2' })
    expect(screen.getAllByTestId('dashboard-request-card')).toHaveLength(1)
    expect(screen.getByTestId('dashboard-request-card')).toHaveTextContent('Another one.')
  })

  it('lets the Owner approve and decline from the docked card', async () => {
    const user = userEvent.setup()
    locate(IN_VIEW, '/settings')
    const { onDecide } = show([request()], { canDecide: true, openRequestId: 'r1' })
    await user.click(screen.getByTestId('dashboard-request-allow-once-btn'))
    expect(onDecide).toHaveBeenLastCalledWith('r1', { decision: 'approve' })
    await user.click(screen.getByTestId('dashboard-request-deny-btn'))
    expect(onDecide).toHaveBeenLastCalledWith('r1', { decision: 'decline' })
  })

  it('lets the Viewer who asked withdraw from the docked card', async () => {
    locate({})
    const { onWithdraw } = show([request({ mine: true })], { openRequestId: 'r1' })
    await userEvent.setup().click(screen.getByTestId('dashboard-request-withdraw-btn'))
    expect(onWithdraw).toHaveBeenCalledWith('r1')
  })

  it.each(WAYS_TO_LEAVE)('closes on %s', async (_name, leave) => {
    locate({})
    const { onRequestOpenChange } = show([request()], { openRequestId: 'r1' })
    await opened()
    leave()
    expect(onRequestOpenChange).toHaveBeenCalledExactlyOnceWith('r1', false)
  })

  it('goes beside its pin once the element is in view, and back to the edge when it leaves', () => {
    locate({})
    const { again, onRequestOpenChange } = show([request()], { openRequestId: 'r1' })
    expect(screen.getByTestId('dashboard-request-docked')).toBeInTheDocument()

    locate(IN_VIEW)
    again([request()])
    expect(screen.queryByTestId('dashboard-request-docked')).toBeNull()
    expect(screen.getByTestId('dashboard-request-pin')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('dashboard-request-card')).toBeInTheDocument()

    locate({ 'anchor:r1': box({ x: 100, y: 900, width: 400, height: 100 }, false) })
    again([request()])
    expect(screen.getByTestId('dashboard-request-docked')).toContainElement(screen.getByTestId('dashboard-request-card'))
    // Still open all along: moving the card is not closing it.
    expect(onRequestOpenChange).not.toHaveBeenCalled()
  })

  it('holds finished work while a done request\'s docked card is read', () => {
    const onHold = vi.fn()
    locate({})
    show([request({ status: 'done', sessionId: 's1', decidedBy: MAYA, closedAt: Date.now() })], { openRequestId: 'r1', onHold })
    expect(onHold).toHaveBeenLastCalledWith(true)
  })

  it('shows nothing for a request that is not in the list', () => {
    locate({})
    show([request()], { openRequestId: 'gone' })
    expect(screen.queryByTestId('dashboard-request-card')).toBeNull()
  })
})
