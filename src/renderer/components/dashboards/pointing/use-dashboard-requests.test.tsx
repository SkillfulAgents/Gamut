// @vitest-environment jsdom
import { act, render, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardWorkList, DashboardWorkView } from '@shared/lib/dashboard-work/schema'
import type { DashboardPointingLayerProps } from './dashboard-pointing-layer'

const mocks = vi.hoisted(() => ({
  isAuthMode: true,
  list: undefined as unknown,
  fetchedAfterMount: true,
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
    return { data: mocks.list, isFetchedAfterMount: mocks.fetchedAfterMount }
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
vi.mock('../comments/dashboard-comment-overlay', () => ({ DashboardCommentOverlay: () => null }))
vi.mock('sonner', () => ({ toast: { success: vi.fn() } }))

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

/** The hook with its overlays drawn, as the dashboard view has them: what it gives the layer is read from `layer()`. */
function renderOverlays(openRequestId?: string) {
  function Overlays() {
    const pointing = useDashboardPointing({
      frameRef, frameLoads: 0, frameReady: true, agentSlug: 'agent-a', routeAgentSlug: 'agent-a', agent, dashboardSlug: 'revenue',
      canInstruct: true, active: true, ...(openRequestId ? { openRequestId } : {}),
    })
    return <>{pointing.overlays}</>
  }
  render(<Overlays />)
}
const layer = () => mocks.layer as DashboardPointingLayerProps

beforeEach(() => {
  mocks.isAuthMode = true
  mocks.list = list([])
  mocks.fetchedAfterMount = true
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
