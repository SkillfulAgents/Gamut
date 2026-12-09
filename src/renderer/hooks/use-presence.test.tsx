// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, renderHook } from '@testing-library/react'
import { useQuery } from '@tanstack/react-query'
import { PRESENCE_HEARTBEAT_MS, type PresentPerson } from '@shared/lib/presence/presence-schema'
import { PresenceHeartbeat, presencePlaceOf, usePeopleHereBySession } from './use-presence'

const state = vi.hoisted(() => ({
  location: { selectedAgentSlug: 'revenue' as string | null, view: { kind: 'session', id: 's1' } as { kind: string; id?: string; slug?: string } },
  user: { isAuthMode: true, agentMemberCount: (_slug: string): number => 3 },
}))
const apiFetch = vi.hoisted(() => vi.fn(async (_path: string, _init?: RequestInit) => new Response('{"ok":true}')))
vi.mock('@renderer/lib/api', () => ({ apiFetch }))
vi.mock('@renderer/router/use-route-location', () => ({ useRouteLocation: () => state.location }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => state.user }))
vi.mock('@renderer/hooks/use-agents', () => ({ useResolvedAgentId: (slug: string | undefined) => slug }))
vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn(), useQueryClient: vi.fn() }))

/** Every report sent so far, as "path state place". */
function reports(): string[] {
  return apiFetch.mock.calls.map(([path, init]) => {
    const body = JSON.parse(String(init?.body)) as { state: string; place?: { kind: string; sessionId?: string; dashboardSlug?: string }; tabId: string }
    const place = body.place ? ` ${body.place.sessionId ?? body.place.dashboardSlug ?? body.place.kind}` : ''
    return `${path} ${body.state}${place}`
  })
}
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}
const PATH = '/api/agents/revenue/presence'

beforeEach(() => {
  vi.useFakeTimers()
  apiFetch.mockClear()
  vi.mocked(useQuery).mockReset()
  state.location = { selectedAgentSlug: 'revenue', view: { kind: 'session', id: 's1' } }
  state.user = { isAuthMode: true, agentMemberCount: () => 3 }
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
})
afterEach(async () => {
  cleanup()
  await sent()
  vi.useRealTimers()
})

/** Lets the queued reports go out: each waits for the one before it. */
const sent = () => vi.advanceTimersByTimeAsync(0)

describe('presencePlaceOf', () => {
  it('reports a session and a dashboard, and nothing else', () => {
    expect(presencePlaceOf({ kind: 'session', id: 's1' })).toEqual({ kind: 'session', sessionId: 's1' })
    expect(presencePlaceOf({ kind: 'dashboard', slug: 'revenue' })).toEqual({ kind: 'dashboard', dashboardSlug: 'revenue' })
    expect(presencePlaceOf({ kind: 'home' })).toBeNull()
    expect(presencePlaceOf({ kind: 'secrets' })).toBeNull()
  })
})

describe('usePresenceHeartbeat', () => {
  it('reports on arrival and again every 30 seconds while the page is visible', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`])
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 2)
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} here s1`, `${PATH} here s1`])
  })

  it('uses one tab id for every report of this tab', async () => {
    const view = render(<PresenceHeartbeat />)
    view.unmount()
    await sent()
    const tabIds = apiFetch.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { tabId: string }).tabId)
    expect(new Set(tabIds).size).toBe(1)
    expect(tabIds[0]!.length).toBeGreaterThanOrEqual(8)
  })

  it('reports only the new place when the route moves within the agent', async () => {
    const view = render(<PresenceHeartbeat />)
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'dashboard', slug: 'q3' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    // One report: the server moves the tab and announces the change once.
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} here q3`])
  })

  it('says it left when the route moves to a view that is not a place, or to another agent', async () => {
    const view = render(<PresenceHeartbeat />)
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'home' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} left`])
    state.location = { selectedAgentSlug: 'support', view: { kind: 'session', id: 's9' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'session', id: 's1' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    // Leaving one agent for another is a "left" there and a "here" here.
    expect(reports().slice(2)).toEqual(['/api/agents/support/presence here s9', '/api/agents/support/presence left', `${PATH} here s1`])
  })

  it('leaves when the page is hidden, stops renewing, and comes back when it shows again', async () => {
    render(<PresenceHeartbeat />)
    setHidden(true)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 3)
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} left`])
    setHidden(false)
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} left`, `${PATH} here s1`])
  })

  it('does not report from a page that opens hidden', async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    render(<PresenceHeartbeat />)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports()).toEqual([])
  })

  it('leaves at once, with a request that outlives the page, when the page goes away', async () => {
    render(<PresenceHeartbeat />)
    await sent()
    // The arrival report is still unanswered: the leave does not wait behind it.
    let answer = (_response: Response) => {}
    apiFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    window.dispatchEvent(new Event('pagehide'))
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} here s1`, `${PATH} left`])
    expect(apiFetch.mock.calls[2]![1]).toMatchObject({ keepalive: true })
    answer(new Response('{}'))
  })

  it('sends one report at a time, in order, so a "left" cannot overtake the "here" after it', async () => {
    const answers: ((response: Response) => void)[] = []
    apiFetch.mockImplementation(() => new Promise<Response>(resolve => { answers.push(resolve) }))
    // Arrive, leave and arrive again before the server has answered anything.
    const view = render(<PresenceHeartbeat />)
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'home' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    state.location = { selectedAgentSlug: 'revenue', view: { kind: 'dashboard', slug: 'q3' } }
    view.rerender(<PresenceHeartbeat />)
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`])
    answers[0]!(new Response('{}'))
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} left`])
    answers[1]!(new Response('{}'))
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} left`, `${PATH} here q3`])
    answers[2]!(new Response('{}'))
    apiFetch.mockImplementation(async () => new Response('{"ok":true}'))
  })

  it('leaves on unmount', async () => {
    render(<PresenceHeartbeat />).unmount()
    await sent()
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} left`])
  })

  it.each([
    ['outside auth mode', () => { state.user = { ...state.user, isAuthMode: false } }],
    ['for an agent only one person can open', () => { state.user = { ...state.user, agentMemberCount: () => 1 } }],
    ['on a view that is not a place', () => { state.location = { selectedAgentSlug: 'revenue', view: { kind: 'secrets' } } }],
    ['on the agent\'s home', () => { state.location = { selectedAgentSlug: 'revenue', view: { kind: 'home' } } }],
    ['outside any agent', () => { state.location = { selectedAgentSlug: null, view: { kind: 'home' } } }],
  ])('reports nothing %s', async (_name, arrange) => {
    arrange()
    render(<PresenceHeartbeat />)
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    expect(reports()).toEqual([])
  })

  it('swallows a failed report', async () => {
    apiFetch.mockRejectedValueOnce(new Error('offline'))
    render(<PresenceHeartbeat />)
    await sent()
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS)
    // The failure does not stop the reports after it.
    expect(reports()).toEqual([`${PATH} here s1`, `${PATH} here s1`])
  })
})

describe('usePeopleHereBySession', () => {
  const person = (id: string, place: PresentPerson['place']): PresentPerson => ({ id, name: id, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue', place })
  const read = (data: PresentPerson[] | undefined) => vi.mocked(useQuery).mockReturnValue({ data } as ReturnType<typeof useQuery>)

  it('groups the people in sessions by session, in the order they were read, and leaves out dashboards', () => {
    read([
      person('sam', { kind: 'session', sessionId: 's1' }),
      person('nora', { kind: 'dashboard', dashboardSlug: 'q3' }),
      person('priya', { kind: 'session', sessionId: 's2' }),
      person('maya', { kind: 'session', sessionId: 's1' }),
    ])
    const { result } = renderHook(() => usePeopleHereBySession('revenue', true))
    expect([...result.current].map(([sessionId, here]) => [sessionId, here.map(p => p.id)])).toEqual([['s1', ['sam', 'maya']], ['s2', ['priya']]])
    // One read, of this agent.
    expect(vi.mocked(useQuery)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(useQuery).mock.calls[0][0]).toMatchObject({ queryKey: ['agent-presence', 'revenue'], enabled: true })
  })

  it.each([
    ['for an agent only one person can open', () => {}, false],
    ['outside auth mode', () => { state.user = { ...state.user, isAuthMode: false } }, true],
  ])('reads nothing %s', (_name, arrange, enabled) => {
    arrange()
    read(undefined)
    const { result } = renderHook(() => usePeopleHereBySession('revenue', enabled))
    expect(result.current.size).toBe(0)
    expect(vi.mocked(useQuery).mock.calls[0][0]).toMatchObject({ enabled: false })
  })
})
