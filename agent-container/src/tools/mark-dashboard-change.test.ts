import { afterEach, describe, expect, it, vi } from 'vitest'
import * as hostEvents from '../host-events'
import { makeMarkDashboardChangeTool } from './mark-dashboard-change'

type Handler = (args: { dashboard: string; selector: string; note: string }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
const handlerOf = (sessionId: () => string) => (makeMarkDashboardChangeTool(sessionId) as unknown as { handler: Handler }).handler

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('mark_dashboard_change', () => {
  it('hands the host the dashboard, the element, the note and the session that is calling now', async () => {
    const notify = vi.spyOn(hostEvents, 'notifyDashboardChangeMarked').mockResolvedValue(true)
    let sessionId = 'session-1'
    const handler = handlerOf(() => sessionId)
    const result = await handler({ dashboard: 'revenue', selector: '  #chart ', note: ' Each bar is now split by region. ' })
    expect(notify).toHaveBeenCalledWith({ dashboardSlug: 'revenue', sessionId: 'session-1', selector: '#chart', note: 'Each bar is now split by region.' })
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toBe('Marked #chart on the "revenue" dashboard.')

    // The id is read at call time: a restarted query has another.
    sessionId = 'session-2'
    await handler({ dashboard: 'revenue', selector: '#chart', note: 'n' })
    expect(notify.mock.calls[1][0].sessionId).toBe('session-2')
  })

  it('says so when the host refuses the mark or cannot be reached', async () => {
    vi.spyOn(hostEvents, 'notifyDashboardChangeMarked').mockRejectedValueOnce(new Error('Host rejected dashboard-change-marked event (HTTP 409)'))
    const refused = await handlerOf(() => 's')({ dashboard: 'revenue', selector: '#chart', note: 'n' })
    expect(refused).toMatchObject({ isError: true })
    expect(refused.content[0].text).toContain('HTTP 409')

    vi.spyOn(hostEvents, 'notifyDashboardChangeMarked').mockResolvedValueOnce(false)
    expect(await handlerOf(() => 's')({ dashboard: 'revenue', selector: '#chart', note: 'n' })).toMatchObject({ isError: true })
  })

  it.each(['body', ' BODY ', 'html', ':root', 'html > body', 'html body'])('refuses %j, the whole page, and says what to mark instead', async (selector) => {
    const notify = vi.spyOn(hostEvents, 'notifyDashboardChangeMarked').mockResolvedValue(true)
    const result = await handlerOf(() => 's')({ dashboard: 'revenue', selector, note: 'Removed the footer.' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('the card or section it was in')
    expect(notify).not.toHaveBeenCalled()
  })

  it('still marks an element inside the body', async () => {
    const notify = vi.spyOn(hostEvents, 'notifyDashboardChangeMarked').mockResolvedValue(true)
    expect((await handlerOf(() => 's')({ dashboard: 'revenue', selector: 'body > main', note: 'n' })).isError).toBeUndefined()
    expect(notify).toHaveBeenCalledOnce()
  })

  it('posts the event to the host on the container\'s own event path, with its token', async () => {
    vi.stubEnv('SUPERAGENT_HOST_API_URL', 'http://host:47891/')
    vi.stubEnv('PROXY_TOKEN', 'token-1')
    vi.stubEnv('SUPERAGENT_AGENT_SLUG', 'agent-a')
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await handlerOf(() => 'session-1')({ dashboard: 'revenue', selector: '#chart', note: 'Split by region.' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://host:47891/agent-bootstrap/agent-a/events/dashboard-change-marked')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer token-1' })
    expect(JSON.parse(init.body as string)).toEqual({ dashboardSlug: 'revenue', sessionId: 'session-1', selector: '#chart', note: 'Split by region.' })
  })
})
