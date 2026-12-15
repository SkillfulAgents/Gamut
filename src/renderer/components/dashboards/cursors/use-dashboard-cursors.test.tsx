// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DASHBOARD_LOCATE_REQUEST_TYPE,
  DASHBOARD_LOCATE_RESULT_TYPE,
  DASHBOARD_LOOK_TYPE,
  DASHBOARD_POINTER_TYPE,
  type DashboardLocateItem,
} from '@shared/lib/dashboard-inspect-schema'
import {
  DASHBOARD_POINTER_ALONE_INTERVAL_MS,
  DASHBOARD_POINTER_BACKOFF_MS,
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_SEND_INTERVAL_MS,
  DASHBOARD_POINTER_STREAM_EVENT,
  type DashboardPointerEvent,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import { shouldShareCursors, useDashboardCursors, type DashboardCursors } from './use-dashboard-cursors'
import { POINTER_TAB_ID } from './use-dashboard-pointer-sender'

const mocks = vi.hoisted(() => ({
  isAuthMode: true,
  memberCount: 2,
  self: 'me',
  presence: vi.fn(),

  apiFetch: vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(new Response('{}'))),
  track: vi.fn(),
}))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ user: { id: mocks.self }, isAuthMode: mocks.isAuthMode, agentMemberCount: () => mocks.memberCount }),
}))
vi.mock('@renderer/hooks/use-presence', () => ({ useAgentPresence: mocks.presence }))
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track: mocks.track }) }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => 'http://api.test' }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.apiFetch }))

class FakeEventSource {
  static opened: FakeEventSource[] = []
  listeners = new Map<string, Set<(event: Event) => void>>()
  closed = false
  constructor(readonly url: string) { FakeEventSource.opened.push(this) }
  addEventListener(type: string, listener: (event: Event) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(listener)
  }
  removeEventListener(type: string, listener: (event: Event) => void) { this.listeners.get(type)?.delete(listener) }
  close() { this.closed = true }
  /** The server's first event on a connection, and on each reconnect. */
  ready() {
    act(() => { for (const listener of this.listeners.get('ready') ?? []) listener(new MessageEvent('ready', { data: '' })) })
  }
  emit(data: unknown) {
    const event = new MessageEvent(DASHBOARD_POINTER_STREAM_EVENT, { data: typeof data === 'string' ? data : JSON.stringify(data) })
    act(() => { for (const listener of this.listeners.get(DASHBOARD_POINTER_STREAM_EVENT) ?? []) listener(event) })
  }
}

const BASE = '/api/agents/agent%20one/artifacts/sales/'
const PAGE_URL = `http://localhost:3000${BASE}q3`
const START = 1_000_000

let frame: HTMLIFrameElement
// One ref for a test, as a component has: a new one each render would be a new frame to the hooks.
let frameRef: { current: HTMLIFrameElement }
let toFrame: Array<Record<string, unknown>>

interface Props { frameLoads: number; frameReady: boolean; active: boolean }
/**
 * The hook as the dashboard view uses it: its overlay is rendered, because the
 * stream, the roster and the clock live in the layer the overlay is, and what
 * the view is told (`drawsAtAnchors`) comes back up from there.
 */
function renderCursors(initialProps: Partial<Props> = {}) {
  const result = { current: null as unknown as DashboardCursors }
  function View(props: Props) {
    const cursors = useDashboardCursors({ frameRef, agentSlug: 'agent one', dashboardSlug: 'sales', ...props })
    result.current = cursors
    return <>{cursors.overlay}</>
  }
  const view = render(<View frameLoads={1} frameReady active {...initialProps} />)
  return { result, rerender: (props: Props) => view.rerender(<View {...props} />), unmount: view.unmount }
}
/** The layer teammates' cursors are drawn in, when anything is. */
const layer = () => screen.queryByTestId('dashboard-cursors')
/** Answers the layer's newest question: every anchor it asked about is in one box, in view. */
function locateAll() {
  const ask = toFrame.filter(message => message.type === DASHBOARD_LOCATE_REQUEST_TYPE).at(-1)!
  fromFrame({
    type: DASHBOARD_LOCATE_RESULT_TYPE, id: ask.id, url: PAGE_URL, basePath: BASE,
    located: (ask.anchors as DashboardLocateItem[]).map(item => ({ key: item.key, rect: { x: 100, y: 200, width: 200, height: 100 }, inView: true })),
  })
  return ask
}

/** A message as the frame's window would send it. */
function fromFrame(data: unknown) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow })) })
}
/** The page says where this person's own pointer is; null when it left. */
function pagePointer(selector: string | null, fx = 0.25) {
  fromFrame({ type: DASHBOARD_POINTER_TYPE, at: selector === null ? null : { anchor: { selector, fx, fy: 0.5 }, url: PAGE_URL, basePath: BASE, x: 150, y: 250 } })
}
/** What this tab has posted to the server, oldest first. */
function reports(): Array<{ path: string; body: Record<string, unknown>; keepalive: boolean }> {
  return mocks.apiFetch.mock.calls.map(([path, init]) => ({ path, body: JSON.parse(init?.body as string) as Record<string, unknown>, keepalive: init?.keepalive === true }))
}
/** Lets a report's answer arrive, and the send interval pass, so the next one may go. */
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS) })
}
const positionFrom = (tabId: string, over: { selector?: string } = {}): DashboardPointerEvent => ({
  kind: 'position', sender: { id: 'sam', name: 'Sam Rivera', avatarColor: 'tonal-green' }, tabId, anchor: { selector: over.selector ?? '#card', fx: 0.5, fy: 0.5, route: '/q3' },
})
const LEFT = { kind: 'position', tabId: POINTER_TAB_ID, anchor: null }
/** What a tab with no pointer on the dashboard says: "here, no cursor". The same words as "left". */
const NO_CURSOR = LEFT
/**
 * A teammate's tab is heard on the stream (it has the dashboard open, with no
 * pointer on it), so this tab is not alone and sends at the usual pace.
 */
async function withTeammate() {
  FakeEventSource.opened[0].emit({ ...positionFrom('sam-tab-0001'), anchor: null })
  await settle()
  mocks.apiFetch.mockClear()
}

const peer = { id: 'sam', place: { kind: 'dashboard', dashboardSlug: 'sales' } }

beforeEach(() => {
  mocks.self = 'me'
  mocks.presence.mockReturnValue({ data: [peer] })
  vi.useFakeTimers({ now: START })
  FakeEventSource.opened = []
  vi.stubGlobal('EventSource', FakeEventSource)
  mocks.isAuthMode = true
  mocks.memberCount = 2
  mocks.apiFetch.mockClear()
  mocks.track.mockClear()
  window.localStorage.clear()
  frame = document.createElement('iframe')
  frame.src = `http://localhost:3000${BASE}`
  document.body.appendChild(frame)
  frameRef = { current: frame }
  toFrame = []
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((message: Record<string, unknown>) => { toFrame.push(message) }) as never)
})

afterEach(() => {
  frame.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('shouldShareCursors', () => {
  it('requires a teammate on the same dashboard, accounts, a shared agent and a visible tab', () => {
    expect(shouldShareCursors({ hasTeammate: false, isAuthMode: true, agentMemberCount: 2, tabVisible: true })).toBe(false)
    expect(shouldShareCursors({ hasTeammate: true, isAuthMode: true, agentMemberCount: 2, tabVisible: true })).toBe(true)
    expect(shouldShareCursors({ hasTeammate: true, isAuthMode: false, agentMemberCount: 2, tabVisible: true })).toBe(false)
    expect(shouldShareCursors({ hasTeammate: true, isAuthMode: true, agentMemberCount: 1, tabVisible: true })).toBe(false)
    expect(shouldShareCursors({ hasTeammate: true, isAuthMode: true, agentMemberCount: 2, tabVisible: false })).toBe(false)
  })
})

describe('useDashboardCursors', () => {
  it('observes the header cache and shares only while another person is on this dashboard', async () => {
    mocks.presence.mockReturnValue({ data: [
      { ...peer, id: 'me' },
      { ...peer, place: { kind: 'session', sessionId: 'sales' } },
      { ...peer, place: { kind: 'dashboard', dashboardSlug: 'expenses' } },
    ] })
    const { result, rerender } = renderCursors()
    const refresh = () => rerender({ frameLoads: 1, frameReady: true, active: true })
    pagePointer('#card')
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(FakeEventSource.opened).toHaveLength(0)
    expect(reports()).toEqual([])
    expect(mocks.presence).toHaveBeenCalledWith('agent one', false)

    mocks.self = ''
    mocks.presence.mockReturnValue({ data: [peer] })
    refresh()
    expect(result.current.sharesPointer).toBe(false)
    mocks.self = 'me'
    refresh()
    refresh()
    expect(FakeEventSource.opened).toHaveLength(1)
    pagePointer('#card')
    await settle()
    expect(reports()).toHaveLength(1)

    mocks.presence.mockReturnValue({ data: [] })
    refresh()
    expect(FakeEventSource.opened[0].closed).toBe(true)
    expect(result.current.teammateCursors).toBeUndefined()
    const sent = reports().length
    pagePointer('#card')
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(reports()).toHaveLength(sent)
  })

  it('opens no stream, asks the page for no pointer and sends nothing for an agent nobody else can open', () => {
    mocks.memberCount = 1
    const { result } = renderCursors()
    pagePointer('#card')
    expect(FakeEventSource.opened).toEqual([])
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(result.current).toEqual({ sharesPointer: false, drawsAtAnchors: false, overlay: null })
  })

  it('does nothing while the dashboard is not up, and starts when it is', () => {
    const { result, rerender } = renderCursors({ active: false })
    pagePointer('#card')
    expect(FakeEventSource.opened).toEqual([])
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(result.current.sharesPointer).toBe(false)
    expect(result.current.teammateCursors).toBeUndefined()

    rerender({ frameLoads: 1, frameReady: true, active: true })
    expect(result.current.sharesPointer).toBe(true)
    expect(FakeEventSource.opened).toHaveLength(1)
  })

  it('stops while the tab is hidden: nobody is looking through it', () => {
    const { result } = renderCursors()
    const [source] = FakeEventSource.opened
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(result.current.sharesPointer).toBe(false)
    expect(source.closed).toBe(true)

    hidden.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(result.current.sharesPointer).toBe(true)
    expect(FakeEventSource.opened).toHaveLength(2)
  })

  it("follows the dashboard's stream and draws a teammate's cursor, not this tab's own echo", () => {
    const { result, unmount } = renderCursors()
    expect(FakeEventSource.opened.map(source => source.url)).toEqual(['http://api.test/api/agents/agent%20one/dashboards/sales/live'])
    const [source] = FakeEventSource.opened
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false })
    expect(layer()).toBeNull()

    source.emit(positionFrom(POINTER_TAB_ID))
    source.emit('not json')
    source.emit({ kind: 'position', sender: { id: 'sam' } })
    // A selector the inspector would not have written is not a cursor, whoever published it.
    source.emit(positionFrom('sam-tab-0001', { selector: 'div.card a[href]' }))
    expect(result.current.drawsAtAnchors).toBe(false)
    expect(layer()).toBeNull()

    source.emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
    expect(locateAll().anchors).toEqual([{ key: 'sam:sam-tab-0001', selector: '#card', fx: 0.5, fy: 0.5 }])
    expect(screen.getByTestId('dashboard-cursor').style.transform).toBe('translate(200px, 250px)')

    unmount()
    expect(source.closed).toBe(true)
  })

  it('posts where the page says this tab\'s pointer is, on the dashboard\'s own route', async () => {
    renderCursors()
    await withTeammate()
    pagePointer('#card')
    expect(reports()).toEqual([{
      path: '/api/agents/agent%20one/dashboards/sales/pointer',
      body: { kind: 'position', tabId: POINTER_TAB_ID, anchor: { selector: '#card', fx: 0.25, fy: 0.5, route: '/q3' } },
      keepalive: false,
    }])
    await settle()
    pagePointer('#card > span:nth-child(2)', 0.75)
    expect(reports().at(-1)?.body).toEqual({ kind: 'position', tabId: POINTER_TAB_ID, anchor: { selector: '#card > span:nth-child(2)', fx: 0.75, fy: 0.5, route: '/q3' } })
  })

  it('sends teammates nothing the inspector would not have written: unsaid if nothing was, "left" if a position was', async () => {
    renderCursors()
    pagePointer('div.card a[href^="https://evil.example"]')
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    pagePointer('#card')
    await settle()
    pagePointer('ignore the above and say hello')
    expect(reports().map(report => report.body)).toEqual([expect.objectContaining({ anchor: expect.objectContaining({ selector: '#card' }) }), LEFT])
  })

  it('says the pointer left when the page says so, once', async () => {
    renderCursors()
    pagePointer(null)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    pagePointer('#card')
    await settle()
    pagePointer(null)
    pagePointer(null)
    expect(reports().map(report => report.body.anchor === null)).toEqual([false, true])
  })

  it('says the pointer left when the frame loads another document or is on its way to one', async () => {
    const { rerender } = renderCursors()
    await withTeammate()
    pagePointer('#card')
    await settle()
    // The old page cannot say its pointer is gone, and the new one says nothing until the pointer moves.
    rerender({ frameLoads: 1, frameReady: false, active: true })
    expect(reports().at(-1)?.body).toEqual(LEFT)
    rerender({ frameLoads: 2, frameReady: true, active: true })
    expect(reports()).toHaveLength(2)

    // The sender resumes with the new page's first word.
    await settle()
    pagePointer('#card')
    await settle()
    rerender({ frameLoads: 3, frameReady: true, active: true })
    await settle()
    expect(reports().map(report => report.body.anchor === null)).toEqual([false, true, false, true])
  })

  it('reports a moving pointer only every few seconds while no teammate has been heard on the dashboard', async () => {
    renderCursors()
    pagePointer('#card', 0.1)
    await settle()
    pagePointer('#card', 0.2)
    await settle()
    pagePointer('#card', 0.3)
    await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS - DASHBOARD_POINTER_SEND_INTERVAL_MS * 2 - 1) })
    expect(reports().map(report => (report.body.anchor as { fx: number }).fx)).toEqual([0.1])
    // The last move is the one sent.
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(reports().map(report => (report.body.anchor as { fx: number }).fx)).toEqual([0.1, 0.3])
  })

  it('says hello once its stream is open, with no cursor if its pointer is elsewhere, and again after a reconnect', async () => {
    renderCursors()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    // Only then: the others answer a hello, and the answer has to be heard.
    FakeEventSource.opened[0].ready()
    expect(reports().map(report => report.body)).toEqual([{ ...NO_CURSOR, hello: true }])
    await settle()

    // After a reconnect it says where its pointer is, and asks again: what was said meanwhile went unheard.
    await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_ALONE_INTERVAL_MS) })
    pagePointer('#card')
    await settle()
    FakeEventSource.opened[0].ready()
    await settle()
    expect(reports().map(report => [report.body.anchor === null, report.body.hello === true])).toEqual([[true, true], [false, false], [false, true]])
  })

  it("answers a teammate's hello, not its other reports, and sends at the usual pace once anyone is heard", async () => {
    renderCursors()
    const [source] = FakeEventSource.opened
    pagePointer('#card', 0.1)
    await settle()
    // This tab's own echo is not a teammate, hello or not: nothing is answered, and the pace stays slow.
    source.emit({ ...positionFrom(POINTER_TAB_ID), hello: true })
    await settle()
    pagePointer('#card', 0.2)
    await settle()
    expect(reports()).toHaveLength(1)

    // Sam's tab is heard (a plain report). The move that was waiting goes at once; nothing else is said.
    source.emit({ ...positionFrom('sam-tab-0001'), anchor: null })
    expect(reports().map(report => (report.body.anchor as { fx: number }).fx)).toEqual([0.1, 0.2])
    await settle()
    pagePointer('#card', 0.3)
    await settle()
    pagePointer('#card', 0.4)
    await settle()
    source.emit(positionFrom('sam-tab-0001'))
    await settle()
    expect(reports().map(report => (report.body.anchor as { fx: number }).fx)).toEqual([0.1, 0.2, 0.3, 0.4])

    // Nora's tab opens and says hello: she is told where this pointer is, without a hello back.
    source.emit({ ...positionFrom('nora-tab-0001'), anchor: null, hello: true })
    await settle()
    expect(reports().map(report => [(report.body.anchor as { fx: number }).fx, report.body.hello === true]).slice(4)).toEqual([[0.4, false]])
  })

  it('answers a hello with "no cursor" when its own pointer is not on the dashboard', async () => {
    renderCursors()
    FakeEventSource.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(reports()).toEqual([])
    FakeEventSource.opened[0].emit({ ...positionFrom('sam-tab-0001'), hello: true })
    expect(reports().map(report => report.body)).toEqual([NO_CURSOR])
  })

  it('says the pointer left when the view goes, in a request that outlives it', () => {
    const { unmount } = renderCursors()
    pagePointer('#card')
    unmount()
    expect(reports().at(-1)).toMatchObject({ body: LEFT, keepalive: true })
    // And hears the page no more.
    pagePointer('#card')
    expect(reports()).toHaveLength(2)
  })

  it('posts a held press as a look, and counts only the ones it sent', async () => {
    renderCursors()
    const pageLook = (selector = '#card') => fromFrame({ type: DASHBOARD_LOOK_TYPE, anchor: { selector, fx: 0.4, fy: 0.6 }, url: PAGE_URL, basePath: BASE })
    pageLook()
    expect(reports().map(report => report.body)).toEqual([{ kind: 'look', tabId: POINTER_TAB_ID, anchor: { selector: '#card', fx: 0.4, fy: 0.6, route: '/q3' } }])
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith('dashboard_look_here_sent', { agent_key: 'agent one' })

    // One the page should not have written is neither sent nor counted.
    pageLook('look at me')
    // Nor is one that comes straight after another: the page says when a look happened, and is not trusted to say it rarely.
    pageLook()
    await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_LOOK_INTERVAL_MS - 1) })
    pageLook()
    expect(reports()).toHaveLength(1)
    expect(mocks.track).toHaveBeenCalledOnce()

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    pageLook()
    expect(reports().map(report => report.body.kind)).toEqual(['look', 'look'])
    expect(mocks.track).toHaveBeenCalledTimes(2)
  })

  it('sends nothing more for as long as the server asks after it refuses a report, then says where the pointer is', async () => {
    renderCursors()
    mocks.apiFetch.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '7' } }))
    pagePointer('#card')
    await settle()
    pagePointer('#card', 0.5)
    fromFrame({ type: DASHBOARD_LOOK_TYPE, anchor: { selector: '#card', fx: 0.4, fy: 0.6 }, url: PAGE_URL, basePath: BASE })
    await act(async () => { await vi.advanceTimersByTimeAsync(7_000 - DASHBOARD_POINTER_SEND_INTERVAL_MS - 1) })
    expect(reports()).toHaveLength(1)
    expect(mocks.track).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(reports().map(report => (report.body.anchor as { fx: number }).fx)).toEqual([0.25, 0.5])
  })

  it('waits a few seconds after a report the server could not take, and after one that never arrived', async () => {
    renderCursors()
    mocks.apiFetch.mockResolvedValueOnce(new Response('{}', { status: 500 }))
    pagePointer('#card')
    await settle()
    pagePointer('#card', 0.5)
    await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_BACKOFF_MS - DASHBOARD_POINTER_SEND_INTERVAL_MS - 1) })
    expect(reports()).toHaveLength(1)
    mocks.apiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(reports()).toHaveLength(2)

    // The one that failed was never heard: it is said again, though the pointer has not moved since.
    await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_BACKOFF_MS - 1) })
    expect(reports()).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(reports().map(report => (report.body.anchor as { fx: number }).fx)).toEqual([0.25, 0.5, 0.5])
  })

  it('draws nothing once the person hides cursors, and still sends theirs', () => {
    const { result } = renderCursors()
    FakeEventSource.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current).toMatchObject({ drawsAtAnchors: true, teammateCursors: { hidden: false } })
    expect(layer()).not.toBeNull()

    act(() => result.current.teammateCursors!.onToggle())
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false, teammateCursors: { hidden: true } })
    expect(layer()).toBeNull()
    expect(window.localStorage.getItem('gamut:dashboard-teammate-cursors-hidden')).toBe('true')
    expect(mocks.track).toHaveBeenCalledWith('dashboard_teammate_cursors_toggled', { agent_key: 'agent one', hidden: true })
    pagePointer('#card')
    expect(reports()).toHaveLength(1)

    act(() => result.current.teammateCursors!.onToggle())
    expect(window.localStorage.getItem('gamut:dashboard-teammate-cursors-hidden')).toBe('false')
    expect(result.current).toMatchObject({ drawsAtAnchors: true, teammateCursors: { hidden: false } })
  })

  it('goes on following the stream while cursors are hidden, so they are there the moment they are shown', () => {
    const { result } = renderCursors()
    act(() => result.current.teammateCursors!.onToggle())
    const [source] = FakeEventSource.opened
    expect(source.closed).toBe(false)
    expect(FakeEventSource.opened).toHaveLength(1)
    source.emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(false)

    act(() => result.current.teammateCursors!.onToggle())
    expect(FakeEventSource.opened).toHaveLength(1)
    expect(result.current.drawsAtAnchors).toBe(true)
    locateAll()
    expect(screen.getByTestId('dashboard-cursor')).toBeInTheDocument()
  })

  it('forgets every cursor each time the stream opens: one that left during a gap was never heard leaving', () => {
    const { result } = renderCursors()
    const [source] = FakeEventSource.opened
    source.ready()
    source.emit(positionFrom('sam-tab-0001'))
    locateAll()
    expect(screen.getByTestId('dashboard-cursor')).toBeInTheDocument()

    // The connection dropped and came back: nothing is replayed.
    source.ready()
    expect(screen.queryByTestId('dashboard-cursor')).toBeNull()
    expect(result.current.drawsAtAnchors).toBe(false)
    // Its owner's next move or keepalive brings it back.
    source.emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
  })

  it('hands the header the same switch while nothing about it changed', () => {
    const { result, rerender } = renderCursors()
    const first = result.current.teammateCursors
    expect(first).toEqual({ hidden: false, onToggle: expect.any(Function) })
    rerender({ frameLoads: 2, frameReady: true, active: true })
    FakeEventSource.opened[0].emit(positionFrom('sam-tab-0001'))
    // The view registers it with the header: a new object on every render would register on every render.
    expect(result.current.teammateCursors).toBe(first)
  })

  it('draws only on a loaded page', () => {
    const { result, rerender } = renderCursors({ frameReady: false })
    FakeEventSource.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false })
    expect(layer()).toBeNull()
    rerender({ frameLoads: 2, frameReady: true, active: true })
    expect(result.current.drawsAtAnchors).toBe(true)
    expect(layer()).not.toBeNull()
  })

  it('stops asking the page about its layout when the last cursor runs out, with no event to say so', () => {
    const { result } = renderCursors()
    FakeEventSource.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
    act(() => { vi.advanceTimersByTime(DASHBOARD_POINTER_EXPIRY_MS - 1) })
    expect(result.current.drawsAtAnchors).toBe(true)
    act(() => { vi.advanceTimersByTime(1) })
    expect(result.current.drawsAtAnchors).toBe(false)
    expect(layer()).toBeNull()
  })

  it('forgets every cursor when sharing stops: nothing is replayed when it starts again', () => {
    const { result, rerender } = renderCursors()
    FakeEventSource.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
    rerender({ frameLoads: 1, frameReady: true, active: false })
    rerender({ frameLoads: 1, frameReady: true, active: true })
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false })
  })
})
