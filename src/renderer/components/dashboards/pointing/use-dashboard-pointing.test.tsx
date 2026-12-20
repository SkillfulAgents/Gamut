// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardWorkList, DashboardWorkView } from '@shared/lib/dashboard-work/schema'

const mocks = vi.hoisted(() => ({
  list: undefined as unknown,
  fetchedAfterMount: true,
  enabled: [] as boolean[],
}))

vi.mock('./use-dashboard-work', () => ({
  useDashboardWork: (_agent: string, _dashboard: string, enabled: boolean) => {
    mocks.enabled.push(enabled)
    return { data: mocks.list, isFetchedAfterMount: mocks.fetchedAfterMount }
  },
  useMarkDashboardWorkSeen: () => ({ mutate: vi.fn() }),
}))
// A Viewer's requests have their own tests (use-dashboard-requests.test.tsx): here nobody has any.
vi.mock('./use-dashboard-requests', () => ({
  useDashboardRequests: () => ({ openId: null, closeComposer: () => {}, layer: {}, composer: null }),
}))
vi.mock('./dashboard-pointing-layer', () => ({ DashboardPointingLayer: () => null }))

import { useDashboardPointing } from './use-dashboard-pointing'

const ANCHOR = { selector: '#chart', fx: 0.5, fy: 0.5, route: '/', text: '' }
/** The place a comment pointed, while its session works. */
function row(overrides: Partial<DashboardWorkView>): DashboardWorkView {
  return {
    id: 'c1', kind: 'comment', status: 'approved', anchor: ANCHOR, sessionId: 's1', changed: null, createdAt: 0, closedAt: null,
    body: '', requester: null, mine: false, decidedBy: null, declineReason: null,
    ...overrides,
  }
}
const MARK = { kind: 'mark', anchor: null, sessionId: 's', changed: { selector: '#a', note: 'n', at: 100 } } as const
const list = (work: DashboardWorkView[]): DashboardWorkList => ({ work, seenThrough: 0, canDecide: false })

const frameRef = { current: null }
const agent = { slug: 'agent-a', name: 'Revenue Analyst', avatar: undefined }
function renderPointing(options: { active?: boolean } = {}) {
  return renderHook(() => useDashboardPointing({
    frameRef, frameLoads: 0, frameReady: true, agentSlug: 'agent-a', routeAgentSlug: 'agent-a', agent, dashboardSlug: 'revenue',
    active: options.active ?? true,
    canInstruct: true,
  }))
}

beforeEach(() => {
  mocks.list = list([])
  mocks.fetchedAfterMount = true
  mocks.enabled = []
  window.localStorage.clear()
})

describe('the agent on the dashboard', () => {
  it('has no switch until it is at work on an element or has marked something', () => {
    mocks.list = list([row({ status: 'done', closedAt: 5 })])
    expect(renderPointing().result.current.agentOnDashboard).toBeUndefined()

    mocks.list = list([row({})])
    expect(renderPointing().result.current.agentOnDashboard).toMatchObject({ hidden: false })
    mocks.list = list([row({ ...MARK, status: 'done', closedAt: 180 })])
    expect(renderPointing().result.current.agentOnDashboard).toMatchObject({ hidden: false })
  })

  it('says when the page in the frame is out of date: at a new mark and when marked work ends, never for what was there on opening', () => {
    mocks.list = undefined
    expect(renderPointing().result.current.changeSignal).toBeNull()
    // A list cached from an earlier visit is not where things stand now.
    mocks.list = list([row({ ...MARK, status: 'done', changed: { selector: '#a', note: 'n', at: 10 }, closedAt: 20 })])
    mocks.fetchedAfterMount = false
    expect(renderPointing().result.current.changeSignal).toBeNull()
    mocks.fetchedAfterMount = true
    // Work that ended with nothing marked changed nothing on the page.
    mocks.list = list([row({ status: 'done', closedAt: 50 })])
    expect(renderPointing().result.current.changeSignal).toBe(0)
    mocks.list = list([row(MARK)])
    expect(renderPointing().result.current.changeSignal).toBe(100)
    mocks.list = list([row({ ...MARK, status: 'done', closedAt: 180 })])
    expect(renderPointing().result.current.changeSignal).toBe(180)
  })

  it('is hidden by the switch for this browser, and stays hidden on the next visit', () => {
    mocks.list = list([row({})])
    const { result, rerender } = renderPointing()
    // The dashboard view registers the switch with the header on every change: a new
    // object on every render would register on every render, without end.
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

describe('asking the page', () => {
  it('reads what is pinned to the dashboard only once the dashboard is up', () => {
    renderPointing({ active: false })
    expect(mocks.enabled.at(-1)).toBe(false)
    renderPointing()
    expect(mocks.enabled.at(-1)).toBe(true)
  })

  it('to watch its layout only while there is something to draw at an element on a dashboard that is up', () => {
    expect(renderPointing().result.current.drawsAtAnchors).toBe(false)
    mocks.list = list([row({})])
    expect(renderPointing().result.current.drawsAtAnchors).toBe(true)
    expect(renderPointing({ active: false }).result.current.drawsAtAnchors).toBe(false)
    mocks.list = list([row(MARK)])
    expect(renderPointing().result.current.drawsAtAnchors).toBe(true)
  })
})
