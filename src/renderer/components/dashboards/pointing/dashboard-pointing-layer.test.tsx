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

/** The place a comment pointed, while its session works. */
function comment(overrides: Partial<DashboardWorkView> = {}): DashboardWorkView {
  return {
    id: 'c1', kind: 'comment', status: 'approved', anchor: ANCHOR, sessionId: 's1', changed: null, createdAt: Date.now() - 120_000, closedAt: null,
    body: '', requester: null, mine: false, decidedBy: null, declineReason: null,
    ...overrides,
  }
}

const box = (rect: DashboardLocated['rect'], inView = true) => ({ rect, inView })
function locate(entries: Record<string, { rect: DashboardLocated['rect']; inView: boolean }>, route: string | null = '/') {
  mocks.frame = { route, boxes: new Map(Object.entries(entries).map(([key, value]) => [key, { key, ...value }])) }
}

type Props = ComponentProps<typeof DashboardPointingLayer>
function show(work: DashboardWorkView[], props: Partial<Props> = {}) {
  const layer = (listed: DashboardWorkView[], more: Partial<Props>) => (
    <DashboardPointingLayer
      frameRef={{ current: null }}
      frameLoads={0}
      agentSlug="agent-a"
      routeAgentSlug="revenue-analyst"
      agent={{ slug: 'agent-a', name: 'Revenue Analyst', avatar: { color: 'Blue' } as never }}
      work={listed}
      agentHidden={false}
      canDecide={false}
      openRequestId={null}
      onRequestOpenChange={() => {}}
      onDecide={() => {}}
      onWithdraw={() => {}}
      busy={false}
      error={null}
      leaving
      onHold={() => {}}
      showing={0}
      alreadySeen={() => false}
      onFinishedDrawn={() => {}}
      {...more}
    />
  )
  const { rerender } = render(layer(work, props))
  /** The same layer with other rows or props, as the next read of the list gives it. */
  const again = (listed: DashboardWorkView[], more: Partial<Props> = props) => rerender(layer(listed, more))
  return { again }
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
  locate({ 'anchor:c1': box({ x: 100, y: 200, width: 400, height: 100 }) })
})

describe('where things are drawn', () => {
  it('asks the page where the element is, and puts the agent at the comment\'s point inside its box', () => {
    show([comment()])
    expect(mocks.asked).toEqual([{ key: 'anchor:c1', selector: '#chart', fx: 0.25, fy: 0.5 }])
    expect(screen.getByTestId('dashboard-point-agent')).toHaveStyle({ left: '200px', top: '250px' })
  })

  it.each([
    ['is scrolled out of view', () => locate({ 'anchor:c1': box({ x: 100, y: 900, width: 400, height: 100 }, false) })],
    ['cannot be found', () => locate({})],
    ['is on another page of the dashboard', () => locate({ 'anchor:c1': box({ x: 100, y: 200, width: 400, height: 100 }) }, '/settings')],
    ['has not been located yet', () => locate({ 'anchor:c1': box({ x: 100, y: 200, width: 400, height: 100 }) }, null)],
  ])('draws nothing for an element that %s', (_name, arrange) => {
    arrange()
    show([comment()])
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
    expect(screen.queryByTestId('dashboard-point-working')).toBeNull()
  })

  it('never takes a click from the dashboard: only its own controls take the pointer', () => {
    show([comment()])
    expect(screen.getByTestId('dashboard-pointing-layer')).toHaveClass('dashboard-point-layer')
    // dashboard-pointing.css: `.dashboard-point-layer { pointer-events: none }`, and `auto` only on its buttons, links and cards.
  })
})

describe('the agent', () => {
  it('is shown at the element of a comment while its session works, as an agent, with what the session says it is doing', async () => {
    mocks.messages = [{ type: 'assistant', toolCalls: [{ name: 'TodoWrite', input: { todos: [
      { content: 'Read the chart code', status: 'completed', activeForm: 'Reading the chart code' },
      { content: 'Split the bars', status: 'in_progress', activeForm: 'Splitting the bars' },
      { content: 'Check the totals', status: 'pending', activeForm: 'Checking the totals' },
    ] } }] }]
    show([comment()])
    const agent = screen.getByTestId('dashboard-point-agent')
    expect(agent).toHaveStyle({ left: '200px', top: '250px' })
    expect(agent).toHaveAttribute('data-session-id', 's1')
    // Its own avatar and the word "Agent": never a person's face or color.
    expect(screen.getByTestId('agent-avatar')).toHaveAttribute('data-agent', 'agent-a')
    expect(screen.getByTestId('agent-avatar')).toHaveAttribute('data-state', 'working')
    const status = screen.getByTestId('dashboard-point-agent-status')
    expect(status).toHaveTextContent('Agent')
    expect(status).toHaveTextContent('Splitting the bars')
    expect(status).toHaveAccessibleName('Revenue Analyst (agent) is working here: Splitting the bars')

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
    show([comment()])
    expect(screen.getByTestId('dashboard-point-agent-status')).toHaveTextContent('Thinking...')
    await userEvent.setup().click(screen.getByTestId('dashboard-point-agent-status'))
    expect(screen.getByTestId('dashboard-point-agent-steps')).toHaveTextContent('It has not listed its steps.')
  })

  it('is not shown for work that is over, or has no session', () => {
    show([comment({ status: 'done', closedAt: Date.now() }), comment({ id: 'c2', sessionId: null })])
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
  })

  it('outlines what it changed, on whichever page has the element, with its line on a click', async () => {
    locate({ 'mark:m1': box({ x: 40, y: 60, width: 300, height: 120 }) }, '/another-page')
    show([comment({ id: 'm1', kind: 'mark', status: 'done', anchor: null, sessionId: 's9', changed: { selector: '#chart', note: 'Each bar is now split by region.', at: Date.now() - 3 * 60 * 60 * 1000 } })])
    expect(mocks.asked).toEqual([{ key: 'mark:m1', selector: '#chart', fx: 0.5, fy: 0.5 }])
    expect(screen.getByTestId('dashboard-point-changed')).toHaveStyle({ left: '32px', top: '52px', width: '316px', height: '136px' })
    const tag = screen.getByTestId('dashboard-point-changed-tag')
    expect(tag).toHaveTextContent('Agent')
    expect(tag).toHaveTextContent('changed this · 3h')
    await userEvent.setup().click(tag)
    expect(screen.getByTestId('dashboard-point-changed-card')).toHaveTextContent('Each bar is now split by region.')
    expect(screen.getByTestId('dashboard-point-session-link')).toHaveAttribute('href', '/agents/revenue-analyst/sessions/s9')
  })

  it('is hidden by the local switch, at its work and on what it changed', () => {
    locate({ 'anchor:c1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:c1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    show([comment({ changed: { selector: '#chart', note: 'n', at: Date.now() } })], { agentHidden: true })
    expect(screen.queryByTestId('dashboard-point-agent')).toBeNull()
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
    // Nothing of the agent's is asked of the page either.
    expect(mocks.asked).toEqual([])
  })
})

describe('what the agent changed', () => {
  const finishedMark = () => comment({ id: 'm1', kind: 'mark', status: 'done', anchor: null, sessionId: 's9', changed: { selector: '#chart', note: 'Split by region.', at: Date.now() } })
  const MARK_BOX = { 'mark:m1': box({ x: 100, y: 200, width: 400, height: 100 }) }

  it('says when the person starts and stops reading a finished change', () => {
    locate(MARK_BOX)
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

  it.each(WAYS_TO_LEAVE)('closes a change\'s card on %s, so it does not hold the outline by accident', async (_name, leave) => {
    locate(MARK_BOX)
    const onHold = vi.fn()
    show([finishedMark()], { onHold })
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
    await opened()
    leave()
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
    expect(onHold).toHaveBeenLastCalledWith(false)
  })

  it('keeps a change\'s card open on a press in the card, and closes it from its own tag', async () => {
    locate(MARK_BOX)
    show([finishedMark()])
    const tag = screen.getByTestId('dashboard-point-changed-tag')
    fireEvent.click(tag)
    await opened()
    press(screen.getByTestId('dashboard-point-changed-card'))
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
    // The tag's own click decides: one press on it closes the card, and does not open it again.
    press(tag)
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
  })

  it('opens another change\'s card from its tag in one press, closing the first', async () => {
    locate({ ...MARK_BOX, 'mark:m2': box({ x: 100, y: 400, width: 400, height: 100 }) })
    show([finishedMark(), { ...finishedMark(), id: 'm2', changed: { selector: '#b', note: 'Totals added.', at: Date.now() } }])
    const [first, second] = screen.getAllByTestId('dashboard-point-changed-tag')
    press(first)
    await opened()
    press(second)
    expect(screen.getByTestId('dashboard-point-changed-card')).toHaveTextContent('Totals added.')
  })

  it('keeps a change\'s card open when the window loses focus and gets it back: looking at another app is not letting go of it', async () => {
    locate(MARK_BOX)
    show([finishedMark()])
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    await opened()
    fireEvent.blur(window)
    // Back in the window, the focus returns to whatever had it, somewhere outside the card.
    fireEvent.focusIn(document.body)
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
  })

  it('keeps a change\'s card open when the turn ends, and through a refresh of the frame that loses the element for a moment', () => {
    locate(MARK_BOX)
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
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
    // It has: the outline is back with its card open, as the person left it.
    locate(MARK_BOX)
    again([finishedMark()], { showing: 0, leaving: false })
    expect(screen.getByTestId('dashboard-point-changed-card')).toBeInTheDocument()
  })

  it('forgets which change\'s card was open once that change is no longer drawn, so a later mark on the row does not open by itself', () => {
    locate(MARK_BOX)
    const { again } = show([finishedMark()])
    fireEvent.click(screen.getByTestId('dashboard-point-changed-tag'))
    again([])
    expect(screen.queryByTestId('dashboard-point-changed')).toBeNull()
    again([finishedMark()], {})
    expect(screen.getByTestId('dashboard-point-changed')).toBeInTheDocument()
    expect(screen.queryByTestId('dashboard-point-changed-card')).toBeNull()
  })

  it('says what finished work is drawn: nothing while its element is not found, never work still going', () => {
    const onFinishedDrawn = vi.fn()
    const mark = finishedMark()
    locate({})
    show([mark], { onFinishedDrawn })
    expect(onFinishedDrawn).toHaveBeenLastCalledWith({ through: 0, key: '' })

    locate({ ...MARK_BOX, 'mark:m2': box({ x: 0, y: 0, width: 10, height: 10 }) })
    const drawn = vi.fn()
    show([
      mark,
      comment({ id: 'm2', kind: 'mark', anchor: null, sessionId: 's2', changed: { selector: '#b', note: 'n', at: Date.now() + 60_000 } }),
    ], { onFinishedDrawn: drawn })
    // The mark still going does not count, though it is the later one.
    expect(drawn).toHaveBeenLastCalledWith({ through: mark.changed?.at, key: 'm1' })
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

  it('starts every fade in progress over when the few seconds start again, without drawing anything anew', () => {
    locate(MARK_BOX)
    const { again } = show([finishedMark()], { showing: 0 })
    const outline = screen.getByTestId('dashboard-point-changed')
    const fade = { currentTime: 2500 }
    outline.getAnimations = () => [fade as unknown as Animation]
    again([finishedMark()], { showing: 1 })
    expect(screen.getByTestId('dashboard-point-changed')).toBe(outline)
    expect(fade.currentTime).toBe(0)
  })

  it('does not ease out finished work that is being held', () => {
    locate(MARK_BOX)
    show([finishedMark()], { leaving: false })
    expect(screen.getByTestId('dashboard-point-changed')).not.toHaveClass('dashboard-point-leaving')
  })

  it('draws the element the agent is working on with an outline until it says what it changed', () => {
    const { again } = show([comment()])
    expect(screen.getByTestId('dashboard-point-working')).toBeInTheDocument()
    locate({ 'anchor:c1': box({ x: 100, y: 200, width: 400, height: 100 }), 'mark:c1': box({ x: 100, y: 200, width: 400, height: 100 }) })
    again([comment({ changed: { selector: '#chart', note: 'Split by region.', at: Date.now() } })])
    expect(screen.queryByTestId('dashboard-point-working')).toBeNull()
    expect(screen.getByTestId('dashboard-point-changed')).toBeInTheDocument()
  })
})
