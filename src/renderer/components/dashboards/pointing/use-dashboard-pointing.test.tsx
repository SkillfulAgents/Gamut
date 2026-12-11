// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardRequestList, DashboardRequestView } from '@shared/lib/dashboard-requests/schema'

const mocks = vi.hoisted(() => ({
  isAuthMode: true,
  list: undefined as unknown,
  fetchedAfterMount: true,
  enabled: [] as boolean[],
  raise: vi.fn(async () => ({})),
  decide: vi.fn(),
  withdraw: vi.fn(),
}))

vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: mocks.isAuthMode }) }))
vi.mock('./use-dashboard-requests', () => ({
  useDashboardRequests: (_agent: string, _dashboard: string, enabled: boolean) => {
    mocks.enabled.push(enabled)
    return { data: mocks.list, isFetchedAfterMount: mocks.fetchedAfterMount }
  },
  useDashboardRequestActions: () => ({
    raise: { mutateAsync: mocks.raise },
    decide: { mutate: mocks.decide, isPending: false, error: null },
    withdraw: { mutate: mocks.withdraw, isPending: false, error: null },
    markSeen: { mutate: vi.fn() },
  }),
}))
vi.mock('./dashboard-pointing-layer', () => ({ DashboardPointingLayer: () => null }))
vi.mock('../comments/dashboard-comment-overlay', () => ({ DashboardCommentOverlay: () => null }))
vi.mock('sonner', () => ({ toast: { success: vi.fn() } }))

import { useDashboardPointing } from './use-dashboard-pointing'

const ANCHOR = { selector: '#chart', fx: 0.5, fy: 0.5, route: '/', tag: 'div', text: '' }
function row(overrides: Partial<DashboardRequestView>): DashboardRequestView {
  return {
    id: 'r1', kind: 'request', status: 'pending', anchor: ANCHOR, body: 'x', requester: null, mine: false, decidedBy: null,
    declineReason: null, sessionId: null, changed: null, createdAt: 0, closedAt: null, ...overrides,
  }
}
const list = (requests: DashboardRequestView[]): DashboardRequestList => ({ requests, canDecide: false, seenThrough: 0 })

const frameRef = { current: null }
const agent = { slug: 'agent-a', name: 'Revenue Analyst', avatar: undefined }
function renderPointing(options: { canInstruct?: boolean; active?: boolean } = {}) {
  return renderHook(() => useDashboardPointing({
    frameRef, frameLoads: 0, frameReady: true, agentSlug: 'agent-a', routeAgentSlug: 'agent-a', agent, dashboardSlug: 'revenue',
    canInstruct: options.canInstruct ?? false, active: options.active ?? true,
  }))
}

beforeEach(() => {
  mocks.isAuthMode = true
  mocks.list = list([])
  mocks.fetchedAfterMount = true
  mocks.enabled = []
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

describe('the agent on the dashboard', () => {
  it('has no switch until it is at work on an element or has marked something', () => {
    mocks.list = list([row({}), row({ id: 'r2', status: 'approved', sessionId: null }), row({ id: 'r3', status: 'done', sessionId: 's' })])
    expect(renderPointing().result.current.agentOnDashboard).toBeUndefined()

    mocks.list = list([row({ status: 'approved', sessionId: 's1' })])
    expect(renderPointing().result.current.agentOnDashboard).toMatchObject({ hidden: false })
    mocks.list = list([row({ kind: 'mark', anchor: null, status: 'done', changed: { selector: '#a', note: 'n', at: 1 } })])
    expect(renderPointing().result.current.agentOnDashboard).toMatchObject({ hidden: false })
  })

  it('says when the page in the frame is out of date: at a new mark and when marked work ends, never for what was there on opening', () => {
    mocks.list = undefined
    expect(renderPointing().result.current.changeSignal).toBeNull()
    // A list cached from an earlier visit is not where things stand now.
    mocks.list = list([row({ kind: 'mark', anchor: null, status: 'done', sessionId: 's', changed: { selector: '#a', note: 'n', at: 10 }, closedAt: 20 })])
    mocks.fetchedAfterMount = false
    expect(renderPointing().result.current.changeSignal).toBeNull()
    mocks.fetchedAfterMount = true
    mocks.list = list([row({ status: 'done', closedAt: 50 })])
    expect(renderPointing().result.current.changeSignal).toBe(0)
    mocks.list = list([row({ kind: 'mark', anchor: null, status: 'approved', sessionId: 's', changed: { selector: '#a', note: 'n', at: 100 } })])
    expect(renderPointing().result.current.changeSignal).toBe(100)
    mocks.list = list([row({ kind: 'mark', anchor: null, status: 'done', sessionId: 's', changed: { selector: '#a', note: 'n', at: 100 }, closedAt: 180 })])
    expect(renderPointing().result.current.changeSignal).toBe(180)
  })

  it('is hidden by the switch for this browser, and stays hidden on the next visit', () => {
    mocks.list = list([row({ status: 'approved', sessionId: 's1' })])
    const { result, rerender } = renderPointing()
    const first = result.current.agentOnDashboard
    rerender()
    expect(result.current.agentOnDashboard).toBe(first)

    act(() => result.current.agentOnDashboard?.onToggle())
    expect(result.current.agentOnDashboard?.hidden).toBe(true)
    expect(renderPointing().result.current.agentOnDashboard?.hidden).toBe(true)
    act(() => result.current.agentOnDashboard?.onToggle())
    expect(renderPointing().result.current.agentOnDashboard?.hidden).toBe(false)
  })
})

describe('asking the page to watch its layout', () => {
  it('only while there is something to draw at an element on a dashboard that is up', () => {
    expect(renderPointing().result.current.drawsAtAnchors).toBe(false)
    mocks.list = list([row({})])
    expect(renderPointing().result.current.drawsAtAnchors).toBe(true)
    expect(renderPointing({ active: false }).result.current.drawsAtAnchors).toBe(false)
    mocks.list = list([row({ kind: 'mark', anchor: null, changed: { selector: '#a', note: 'n', at: 1 } })])
    expect(renderPointing().result.current.drawsAtAnchors).toBe(true)
  })
})
