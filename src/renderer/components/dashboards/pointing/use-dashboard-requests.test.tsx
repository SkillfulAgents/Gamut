// @vitest-environment jsdom
import { act, render, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardWorkList, DashboardWorkView } from '@shared/lib/dashboard-work/schema'
import type { DashboardPointingLayerProps } from './dashboard-pointing-layer'

const mocks = vi.hoisted(() => ({
  isAuthMode: true,
  list: undefined as unknown,
  fetchedAfterMount: true,
  fetching: false,
  navigate: vi.fn(),
  notice: vi.fn(),
  enabled: [] as boolean[],
  raise: vi.fn(async () => ({})),
  // As a mutation's `mutate`: the caller's own `onError` is how it hears of a failure.
  decide: vi.fn<(variables: { requestId: string }, options: { onError: (error: Error) => void }) => void>(),
  withdraw: vi.fn<(requestId: string, options: { onError: (error: Error) => void }) => void>(),
  /** What the hook last gave the layer. */
  layer: null as unknown,
}))

vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: mocks.isAuthMode }) }))
vi.mock('./use-dashboard-work', () => ({
  useDashboardWork: (_agent: string, _dashboard: string, enabled: boolean) => {
    mocks.enabled.push(enabled)
    return { data: mocks.list, isFetchedAfterMount: mocks.fetchedAfterMount, isFetching: mocks.fetching }
  },
  useDashboardRequestActions: () => ({
    raise: { mutateAsync: mocks.raise },
    decide: { mutate: mocks.decide, isPending: false, error: null },
    withdraw: { mutate: mocks.withdraw, isPending: false, error: null },
  }),
  useMarkDashboardWorkSeen: () => ({ mutate: vi.fn() }),
}))
vi.mock('./dashboard-pointing-layer', () => ({
  DashboardPointingLayer: (props: unknown) => {
    mocks.layer = props
    return null
  },
}))
vi.mock('../comments/dashboard-comment-overlay', () => ({ DashboardCommentOverlay: () => null, DASHBOARD_COMMENT_OVERLAY_CLOSE_MS: 160 }))
vi.mock('sonner', () => ({ toast: Object.assign((message: string) => mocks.notice(message), { success: vi.fn() }) }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))

import { useDashboardPointing } from './use-dashboard-pointing'

const ANCHOR = { selector: '#chart', fx: 0.5, fy: 0.5, route: '/', text: '' }
function row(overrides: Partial<DashboardWorkView>): DashboardWorkView {
  return {
    id: 'r1', kind: 'request', status: 'pending', anchor: ANCHOR, body: 'x', requester: null, mine: false, decidedBy: null,
    declineReason: null, sessionId: null, changed: null, createdAt: 0, closedAt: null, ...overrides,
  }
}
const list = (work: DashboardWorkView[]): DashboardWorkList => ({ work, canDecide: false, seenThrough: 0 })

const frameRef = { current: null }
const agent = { slug: 'agent-a', name: 'Revenue Analyst', avatar: undefined }
function renderPointing(options: { canInstruct?: boolean; active?: boolean } = {}) {
  return renderHook(() => useDashboardPointing({
    frameRef, frameLoads: 0, frameReady: true, agentSlug: 'agent-a', routeAgentSlug: 'agent-a', agent, dashboardSlug: 'revenue',
    canInstruct: options.canInstruct ?? false, active: options.active ?? true,
  }))
}

/**
 * The hook with its overlays drawn, as the dashboard view has them: what it gives the layer is read from `layer()`.
 * `arrive` renders it again with the URL's `request` as the route would after a navigation.
 */
function renderOverlays(openRequestId?: string) {
  function Overlays({ request }: { request?: string }) {
    const pointing = useDashboardPointing({
      frameRef, frameLoads: 0, frameReady: true, agentSlug: 'agent-a', routeAgentSlug: 'agent-a', agent, dashboardSlug: 'revenue',
      canInstruct: true, active: true, ...(request ? { openRequestId: request } : {}),
    })
    return <>{pointing.overlays}</>
  }
  const { rerender } = render(<Overlays request={openRequestId} />)
  return { arrive: (request?: string) => rerender(<Overlays request={request} />) }
}
/** What the last navigation did to the URL's search, given what it was. */
function searchAfterNavigation(previous: Record<string, unknown>): Record<string, unknown> {
  const [options] = mocks.navigate.mock.calls.at(-1) as [{ to: string; replace: boolean; search: (prev: Record<string, unknown>) => Record<string, unknown> }]
  expect(options).toMatchObject({ to: '.', replace: true })
  return options.search(previous)
}
const layer = () => mocks.layer as DashboardPointingLayerProps

beforeEach(() => {
  mocks.isAuthMode = true
  mocks.list = list([])
  mocks.fetchedAfterMount = true
  mocks.fetching = false
  mocks.navigate.mockReset()
  mocks.notice.mockReset()
  mocks.enabled = []
  mocks.layer = null
  mocks.decide.mockReset()
  mocks.withdraw.mockReset()
  window.localStorage.clear()
})

describe('who may request a change', () => {
  it('is someone signed in who cannot instruct the agent', () => {
    expect(renderPointing().result.current.request).toMatchObject({ state: 'idle', disabled: false })
    expect(renderPointing({ canInstruct: true }).result.current.request).toBeUndefined()
  })

  it('is nobody without sign-in: the desktop app\'s one person instructs the agent', () => {
    mocks.isAuthMode = false
    expect(renderPointing({ canInstruct: false }).result.current.request).toBeUndefined()
  })

  it('cannot start a request before the dashboard is up, and its requests are not read until then', () => {
    const { result } = renderPointing({ active: false })
    expect(result.current.request).toMatchObject({ disabled: true })
    expect(mocks.enabled.at(-1)).toBe(false)
  })

  it('keeps the header\'s button the same object while nothing changed, and opens and closes the composer', () => {
    // The dashboard view registers it with the header on every change: a new
    // object on every render would register on every render, without end.
    const { result, rerender } = renderPointing()
    const first = result.current.request
    rerender()
    expect(result.current.request).toBe(first)

    act(() => result.current.request?.onToggle())
    expect(result.current.request).toMatchObject({ state: 'open' })
    act(() => result.current.closeRequest())
    expect(result.current.request?.state).toBe('open')
  })
})

describe('a request on the dashboard', () => {
  it('does not put the agent on the dashboard while it waits, or before its session exists', () => {
    mocks.list = list([row({}), row({ id: 'r2', status: 'approved', sessionId: null })])
    expect(renderPointing().result.current.agentOnDashboard).toBeUndefined()
    mocks.list = list([row({ status: 'approved', sessionId: 's1' })])
    expect(renderPointing().result.current.agentOnDashboard).toMatchObject({ hidden: false })
  })

  it('has the page watch its layout while its pin is drawn', () => {
    mocks.list = list([row({})])
    expect(renderPointing().result.current.drawsAtAnchors).toBe(true)
  })
})

describe('the open request', () => {
  const two = () => list([row({}), row({ id: 'r2' })])

  it('is the one a notification named, among every row the dashboard has', () => {
    mocks.list = list([row({}), row({ id: 'm1', kind: 'mark', anchor: null, status: 'approved', sessionId: 's', changed: { selector: '#a', note: 'n', at: 1 } })])
    renderOverlays('r1')
    expect(layer().openRequestId).toBe('r1')
    expect(layer().work.map((item) => item.id)).toEqual(['r1', 'm1'])
  })

  it('stays listed while its card is open, though its work finished and was already shown', () => {
    mocks.list = { ...list([row({ status: 'done', sessionId: 's', closedAt: 50 }), row({ id: 'r2', status: 'done', sessionId: 's2', closedAt: 50 })]), seenThrough: 100 }
    renderOverlays('r1')
    expect(layer().work.map((item) => item.id)).toEqual(['r1'])
  })

  it('changes to another pin\'s in one press, whichever of the two the layer tells first', () => {
    mocks.list = two()
    renderOverlays('r1')
    act(() => {
      layer().onRequestOpenChange('r2', true)
      layer().onRequestOpenChange('r1', false)
    })
    expect(layer().openRequestId).toBe('r2')
    act(() => {
      layer().onRequestOpenChange('r2', false)
      layer().onRequestOpenChange('r1', true)
    })
    expect(layer().openRequestId).toBe('r1')
    act(() => layer().onRequestOpenChange('r1', false))
    expect(layer().openRequestId).toBeNull()
  })

  it('shows why a decision failed only on the card of the request it was made on', () => {
    mocks.list = two()
    renderOverlays('r1')
    act(() => layer().onDecide('r1', { decision: 'approve' }))
    expect(mocks.decide).toHaveBeenCalledWith({ requestId: 'r1', decision: { decision: 'approve' } }, expect.anything())
    act(() => mocks.decide.mock.calls[0][1].onError(new Error('This request was already decided')))
    expect(layer().error).toBe('This request was already decided')

    // Another request's card says nothing of it.
    act(() => {
      layer().onRequestOpenChange('r2', true)
      layer().onRequestOpenChange('r1', false)
    })
    expect(layer().openRequestId).toBe('r2')
    expect(layer().error).toBeNull()
    // Nor does the first, opened again: it was said once.
    act(() => {
      layer().onRequestOpenChange('r1', true)
      layer().onRequestOpenChange('r2', false)
    })
    expect(layer().openRequestId).toBe('r1')
    expect(layer().error).toBeNull()
  })

  it('shows why a withdrawal failed on its card, until the person acts again', () => {
    mocks.list = two()
    renderOverlays('r1')
    act(() => layer().onWithdraw('r1'))
    act(() => mocks.withdraw.mock.calls[0][1].onError(new Error('This request is no longer waiting')))
    expect(layer().error).toBe('This request is no longer waiting')

    // The next action starts clean, before it is known how it went.
    act(() => layer().onWithdraw('r1'))
    expect(layer().error).toBeNull()
  })

  it('does not show a failure that arrives after its card was closed on the card opened since', () => {
    mocks.list = two()
    renderOverlays('r1')
    act(() => layer().onDecide('r1', { decision: 'approve' }))
    act(() => {
      layer().onRequestOpenChange('r2', true)
      layer().onRequestOpenChange('r1', false)
    })
    act(() => mocks.decide.mock.calls[0][1].onError(new Error('This request was already decided')))
    expect(layer().openRequestId).toBe('r2')
    expect(layer().error).toBeNull()
  })
})

describe('the request named in the URL', () => {
  it('leaves the URL when its card is closed, so the next notification about it opens it again and a reload does not', () => {
    mocks.list = list([row({}), row({ id: 'r2' })])
    const { arrive } = renderOverlays('r1')
    expect(layer().openRequestId).toBe('r1')
    expect(mocks.navigate).not.toHaveBeenCalled()

    act(() => layer().onRequestOpenChange('r1', false))
    expect(layer().openRequestId).toBeNull()
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    // In place, and only `request` goes: nothing else in the search is touched.
    expect(searchAfterNavigation({ request: 'r1', tab: 'x' })).toEqual({ request: undefined, tab: 'x' })

    // The route follows, and a second notification's "Open" names the same request again.
    arrive(undefined)
    expect(layer().openRequestId).toBeNull()
    arrive('r1')
    expect(layer().openRequestId).toBe('r1')
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('leaves the URL when another pin\'s card takes its place, and stays when a card it does not name is closed', () => {
    mocks.list = list([row({}), row({ id: 'r2' })])
    renderOverlays('r1')
    // Some other request's card being let go of says nothing about the URL's.
    act(() => layer().onRequestOpenChange('r2', false))
    expect(mocks.navigate).not.toHaveBeenCalled()
    act(() => {
      layer().onRequestOpenChange('r2', true)
      layer().onRequestOpenChange('r1', false)
    })
    expect(layer().openRequestId).toBe('r2')
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
  })

  it('says once that a request is no longer on the dashboard, and takes it out of the URL', () => {
    // Withdrawn, deleted with its session, or closed more than a day ago: its notification is still in the inbox.
    mocks.list = list([row({ id: 'r2' })])
    const { arrive } = renderOverlays('gone')
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    expect(mocks.notice).toHaveBeenCalledWith('This request is no longer on the dashboard')
    expect(layer().openRequestId).toBeNull()
    expect(searchAfterNavigation({ request: 'gone' })).toEqual({ request: undefined })

    // Rendering again, and the list being read again, do not say it again.
    mocks.list = list([row({ id: 'r2' }), row({ id: 'r3' })])
    arrive('gone')
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    // Opened once more from the same stale notification, it is said once more.
    arrive(undefined)
    arrive('gone')
    expect(mocks.notice).toHaveBeenCalledTimes(2)
  })

  it('says so when the request leaves the dashboard while its card is open', () => {
    mocks.list = list([row({})])
    const { arrive } = renderOverlays('r1')
    expect(mocks.notice).not.toHaveBeenCalled()
    mocks.list = list([])
    arrive('r1')
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    expect(layer().openRequestId).toBeNull()
  })

  it.each([
    ['is a cached one this view has not read itself', () => { mocks.fetchedAfterMount = false }],
    ['is being read again', () => { mocks.fetching = true }],
    ['has not arrived', () => { mocks.list = undefined }],
  ])('waits to judge while the list %s: a request raised a moment ago is not in an older list', (_name, arrange) => {
    mocks.list = list([])
    arrange()
    const { arrive } = renderOverlays('new')
    expect(mocks.notice).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(layer().openRequestId).toBe('new')

    // The read lands with the request in it: its card is simply open.
    mocks.fetchedAfterMount = true
    mocks.fetching = false
    mocks.list = list([row({ id: 'new' })])
    arrive('new')
    expect(mocks.notice).not.toHaveBeenCalled()
    expect(layer().openRequestId).toBe('new')
  })

  it('says nothing about a request that is listed, or when the URL names none', () => {
    mocks.list = list([row({})])
    renderOverlays('r1')
    renderOverlays()
    expect(mocks.notice).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})
