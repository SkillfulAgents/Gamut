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
  DASHBOARD_POINTER_EXPIRY_MS,
  DASHBOARD_POINTER_LOOK_INTERVAL_MS,
  DASHBOARD_POINTER_SEND_INTERVAL_MS,
  type DashboardPointerEvent,
} from '@shared/lib/dashboard-pointer/pointer-schema'
import { shouldShareCursors, useDashboardCursors, type DashboardCursors } from './use-dashboard-cursors'

const mocks = vi.hoisted(() => ({
  isAuthMode: true,
  memberCount: 2,
  self: 'me',
  presence: vi.fn(),

  track: vi.fn(),
}))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ user: { id: mocks.self }, isAuthMode: mocks.isAuthMode, agentMemberCount: () => mocks.memberCount }),
}))
vi.mock('@renderer/hooks/use-presence', () => ({
  // As TanStack Query's `select` does: the hook is handed only what it selected from the cache.
  useAgentPresence: (agentSlug: string, enabled: boolean, select: (people: unknown[]) => unknown) => {
    const query = mocks.presence(agentSlug, enabled) as { data?: unknown[]; isError?: boolean }
    return { ...query, data: query.data && select(query.data) }
  },
}))
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track: mocks.track }) }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => 'http://api.test' }))

class FakeSocket {
  static opened: FakeSocket[] = []
  readyState = 1
  get closed() { return this.readyState === 3 }
  started = false
  pongs = 0
  sent: Record<string, unknown>[] = []
  onclose?: (event: { code: number }) => void
  onmessage?: (event: { data: string }) => void
  constructor(readonly url: string) { FakeSocket.opened.push(this) }
  close(code = 1000) {
    if (this.closed) return
    this.readyState = 3
    act(() => this.onclose?.({ code }))
  }
  message(frame: unknown) { act(() => this.onmessage?.({ data: JSON.stringify(frame) })) }
  async ready() {
    if (this.started || this.closed) return
    this.started = true
    this.message({ kind: 'ready' })
    await settle()
  }
  emit(event: unknown) { this.message({ kind: 'batch', events: [event] }) }
  send(text: string) {
    if (text === 'pong') this.pongs++
    else this.sent.push(JSON.parse(text))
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
 * connection, the roster and the clock live in the layer the overlay is, and what
 * the view is told (`drawsAtAnchors`) comes back up from there.
 */
async function renderCursors(initialProps: Partial<Props> = {}, start = true) {
  const result = { current: null as unknown as DashboardCursors }
  function View(props: Props) {
    const cursors = useDashboardCursors({ frameRef, agentSlug: 'agent one', dashboardSlug: 'sales', ...props })
    result.current = cursors
    return <>{cursors.overlay}</>
  }
  const view = render(<View frameLoads={1} frameReady active {...initialProps} />)
  if (start) await FakeSocket.opened.at(-1)?.ready()
  return { result, rerender: async (props: Props) => {
    view.rerender(<View {...props} />)
    await FakeSocket.opened.at(-1)?.ready()
  }, unmount: view.unmount }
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
function reports() {
  return FakeSocket.opened.flatMap(socket => socket.sent.map(body => ({ body })))
}
/** Lets the send interval pass, so the next position may go. */
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(DASHBOARD_POINTER_SEND_INTERVAL_MS) })
}
const positionFrom = (tabId: string, over: { selector?: string } = {}): DashboardPointerEvent => ({
  kind: 'position', sender: { id: 'sam', name: 'Sam Rivera', avatarColor: 'tonal-green' }, tabId, anchor: { selector: over.selector ?? '#card', fx: 0.5, fy: 0.5, route: '/q3' },
})
const LEFT = { kind: 'position', anchor: null }
const peer = { id: 'sam', place: { kind: 'dashboard', dashboardSlug: 'sales' } }

beforeEach(() => {
  mocks.self = 'me'
  mocks.presence.mockReturnValue({ data: [peer] })
  vi.useFakeTimers({ now: START })
  FakeSocket.opened = []
  vi.stubGlobal('WebSocket', FakeSocket)
  mocks.isAuthMode = true
  mocks.memberCount = 2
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
    const { result, rerender } = await renderCursors()
    const refresh = () => rerender({ frameLoads: 1, frameReady: true, active: true })
    pagePointer('#card')
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(FakeSocket.opened).toHaveLength(0)
    expect(reports()).toEqual([])
    expect(mocks.presence).toHaveBeenCalledWith('agent one', false)

    mocks.self = ''
    mocks.presence.mockReturnValue({ data: [peer] })
    await refresh()
    expect(result.current.sharesPointer).toBe(false)
    mocks.self = 'me'
    await refresh()
    await refresh()
    expect(FakeSocket.opened).toHaveLength(1)
    pagePointer('#card')
    await settle()
    expect(reports()).toHaveLength(1)

    mocks.presence.mockReturnValue({ data: [] })
    await refresh()
    expect(FakeSocket.opened[0].closed).toBe(true)
    expect(result.current.teammateCursors).toBeUndefined()
    const sent = reports().length
    pagePointer('#card')
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(reports()).toHaveLength(sent)
  })

  it('opens no connection, asks the page for no pointer and sends nothing for an agent nobody else can open', async () => {
    mocks.memberCount = 1
    const { result } = await renderCursors()
    pagePointer('#card')
    expect(FakeSocket.opened).toEqual([])
    expect(result.current).toEqual({ sharesPointer: false, drawsAtAnchors: false, overlay: null })
  })

  it('does nothing while the dashboard is not up, and starts when it is', async () => {
    const { result, rerender } = await renderCursors({ active: false })
    pagePointer('#card')
    expect(FakeSocket.opened).toEqual([])
    expect(result.current.sharesPointer).toBe(false)
    expect(result.current.teammateCursors).toBeUndefined()

    await rerender({ frameLoads: 1, frameReady: true, active: true })
    expect(result.current.sharesPointer).toBe(true)
    expect(FakeSocket.opened).toHaveLength(1)
  })

  it('stops while the tab is hidden: nobody is looking through it', async () => {
    const { result } = await renderCursors()
    const [source] = FakeSocket.opened
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(result.current.sharesPointer).toBe(false)
    expect(source.closed).toBe(true)

    hidden.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await FakeSocket.opened[1].ready()
    expect(result.current.sharesPointer).toBe(true)
    expect(FakeSocket.opened).toHaveLength(2)
  })

  it("follows the dashboard's connection and draws a teammate's cursor", async () => {
    const { result, unmount } = await renderCursors()
    expect(FakeSocket.opened.map(source => source.url)).toEqual(['ws://api.test/api/agents/agent%20one/dashboards/sales/cursors'])
    const [source] = FakeSocket.opened
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false })
    expect(layer()).toBeNull()

    source.emit('not json')
    source.emit({ kind: 'position', sender: { id: 'sam' } })
    // A selector the inspector would not have written is not a cursor, whoever published it.
    source.emit(positionFrom('sam-tab-0001', { selector: 'div.card a[href]' }))
    expect(result.current.drawsAtAnchors).toBe(false)
    expect(layer()).toBeNull()

    source.emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
    expect(locateAll().anchors).toEqual([{ key: 'sam', selector: '#card', fx: 0.5, fy: 0.5 }])
    expect(screen.getByTestId('dashboard-cursor').style.transform).toBe('translate(200px, 250px)')

    unmount()
    expect(source.closed).toBe(true)
  })

  it('sends where the page says this tab\'s pointer is, on the dashboard\'s own route', async () => {
    await renderCursors()
    pagePointer('#card')
    expect(reports()).toEqual([{
      body: { kind: 'position', anchor: { selector: '#card', fx: 0.25, fy: 0.5, route: '/q3' } },
    }])
    await settle()
    pagePointer('#card > span:nth-child(2)', 0.75)
    expect(reports().at(-1)?.body).toEqual({ kind: 'position', anchor: { selector: '#card > span:nth-child(2)', fx: 0.75, fy: 0.5, route: '/q3' } })
  })

  it('sends teammates nothing the inspector would not have written: unsaid if nothing was, "left" if a position was', async () => {
    await renderCursors()
    pagePointer('div.card a[href^="https://evil.example"]')
    expect(reports()).toEqual([])

    pagePointer('#card')
    await settle()
    pagePointer('ignore the above and say hello')
    expect(reports().map(report => report.body)).toEqual([expect.objectContaining({ anchor: expect.objectContaining({ selector: '#card' }) }), LEFT])
  })

  it('says the pointer left when the page says so, once', async () => {
    await renderCursors()
    pagePointer(null)
    expect(reports()).toEqual([])
    pagePointer('#card')
    await settle()
    pagePointer(null)
    pagePointer(null)
    expect(reports().map(report => report.body.anchor === null)).toEqual([false, true])
  })

  it('says the pointer left when the frame loads another document or is on its way to one', async () => {
    const { rerender } = await renderCursors()
    pagePointer('#card')
    await settle()
    // The old page cannot say its pointer is gone, and the new one says nothing until the pointer moves.
    await rerender({ frameLoads: 1, frameReady: false, active: true })
    expect(reports().at(-1)?.body).toEqual(LEFT)
    await rerender({ frameLoads: 2, frameReady: true, active: true })
    expect(reports()).toHaveLength(2)

    // The sender resumes with the new page's first word.
    await settle()
    pagePointer('#card')
    await settle()
    await rerender({ frameLoads: 3, frameReady: true, active: true })
    await settle()
    expect(reports().map(report => report.body.anchor === null)).toEqual([false, true, false, true])
  })

  it('answers each ping and reports nothing for a pointer that is not on the dashboard', async () => {
    await renderCursors()
    const [socket] = FakeSocket.opened
    for (let i = 0; i < 4; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      socket.message({ kind: 'ping' })
    }
    expect(socket.pongs).toBe(4)
    expect(socket.sent).toEqual([])
    expect(socket.closed).toBe(false)
  })

  it('closes a connection the server has gone quiet on, and opens another', async () => {
    await renderCursors()
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(FakeSocket.opened[0].closed).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(FakeSocket.opened).toHaveLength(2)
  })

  it('keeps trying for as long as it is wanted, never more often than every 30 s, without switching to HTTP', async () => {
    const { result } = await renderCursors({}, false)
    // A deploy, an outage or a proxy that blocks the upgrade: each attempt fails at once.
    const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]
    for (const [attempt, wait] of waits.entries()) {
      FakeSocket.opened[attempt].close(1006)
      await act(async () => { await vi.advanceTimersByTimeAsync(wait - 1) })
      expect(FakeSocket.opened).toHaveLength(attempt + 1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(FakeSocket.opened).toHaveLength(attempt + 2)
    }
    expect(result.current.sharesPointer).toBe(false)

    // The server is back: cursors are too, and the next drop is retried promptly again.
    await FakeSocket.opened.at(-1)!.ready()
    expect(result.current.sharesPointer).toBe(true)
    FakeSocket.opened.at(-1)!.close(1006)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(FakeSocket.opened).toHaveLength(waits.length + 2)
  })

  it('stops sharing at once when the server closes for lost access, and asks again: a session that ran out closes the same way', async () => {
    const { result } = await renderCursors()
    FakeSocket.opened[0].close(4403)
    await settle()
    expect(result.current.sharesPointer).toBe(false)
    expect(result.current.teammateCursors).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(FakeSocket.opened).toHaveLength(2)
  })

  it('does not ask again after the server refused a frame it sent', async () => {
    const { result } = await renderCursors()
    FakeSocket.opened[0].close(4400)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(FakeSocket.opened).toHaveLength(1)
    expect(result.current.sharesPointer).toBe(false)
  })

  it('sends a held press as a look, and counts only the ones it sent', async () => {
    await renderCursors()
    const pageLook = (selector = '#card') => fromFrame({ type: DASHBOARD_LOOK_TYPE, anchor: { selector, fx: 0.4, fy: 0.6 }, url: PAGE_URL, basePath: BASE })
    pageLook()
    expect(reports().map(report => report.body)).toEqual([{ kind: 'look', anchor: { selector: '#card', fx: 0.4, fy: 0.6, route: '/q3' } }])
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

  it('draws nothing once the person hides cursors, and still sends theirs', async () => {
    const { result } = await renderCursors()
    FakeSocket.opened[0].emit(positionFrom('sam-tab-0001'))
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

  it('goes on following the connection while cursors are hidden, so they are there the moment they are shown', async () => {
    const { result } = await renderCursors()
    act(() => result.current.teammateCursors!.onToggle())
    const [source] = FakeSocket.opened
    expect(source.closed).toBe(false)
    expect(FakeSocket.opened).toHaveLength(1)
    source.emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(false)

    act(() => result.current.teammateCursors!.onToggle())
    expect(FakeSocket.opened).toHaveLength(1)
    expect(result.current.drawsAtAnchors).toBe(true)
    locateAll()
    expect(screen.getByTestId('dashboard-cursor')).toBeInTheDocument()
  })

  it('forgets every cursor each time the connection opens: one that left during a gap was never heard leaving', async () => {
    const { result } = await renderCursors()
    const [source] = FakeSocket.opened
    source.emit(positionFrom('sam-tab-0001'))
    locateAll()
    expect(screen.getByTestId('dashboard-cursor')).toBeInTheDocument()

    // The connection dropped and came back: nothing is replayed.
    source.close(1006)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await FakeSocket.opened[1].ready()
    expect(screen.queryByTestId('dashboard-cursor')).toBeNull()
    expect(result.current.drawsAtAnchors).toBe(false)
    FakeSocket.opened[1].emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
  })

  it('hands the header the same switch while nothing about it changed', async () => {
    const { result, rerender } = await renderCursors()
    const first = result.current.teammateCursors
    expect(first).toEqual({ hidden: false, onToggle: expect.any(Function) })
    await rerender({ frameLoads: 2, frameReady: true, active: true })
    FakeSocket.opened[0].emit(positionFrom('sam-tab-0001'))
    // The view registers it with the header: a new object on every render would register on every render.
    expect(result.current.teammateCursors).toBe(first)
  })

  it('draws only on a loaded page', async () => {
    const { result, rerender } = await renderCursors({ frameReady: false })
    FakeSocket.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false })
    expect(layer()).toBeNull()
    await rerender({ frameLoads: 2, frameReady: true, active: true })
    expect(result.current.drawsAtAnchors).toBe(true)
    expect(layer()).not.toBeNull()
  })

  it('stops asking the page about its layout when the last cursor runs out, with no event to say so', async () => {
    const { result } = await renderCursors()
    FakeSocket.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
    act(() => { vi.advanceTimersByTime(25_000) })
    FakeSocket.opened[0].message({ kind: 'ping' })
    act(() => { vi.advanceTimersByTime(DASHBOARD_POINTER_EXPIRY_MS - 25_001) })
    expect(result.current.drawsAtAnchors).toBe(true)
    act(() => { vi.advanceTimersByTime(1) })
    expect(result.current.drawsAtAnchors).toBe(false)
    expect(layer()).toBeNull()
  })

  it('forgets every cursor when sharing stops: nothing is replayed when it starts again', async () => {
    const { result, rerender } = await renderCursors()
    FakeSocket.opened[0].emit(positionFrom('sam-tab-0001'))
    expect(result.current.drawsAtAnchors).toBe(true)
    await rerender({ frameLoads: 1, frameReady: true, active: false })
    await rerender({ frameLoads: 1, frameReady: true, active: true })
    expect(result.current).toMatchObject({ sharesPointer: true, drawsAtAnchors: false })
  })
})
