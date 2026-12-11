import { describe, it, expect, vi, beforeEach } from 'vitest'

const validateProxyToken = vi.fn(async (_token: string): Promise<string | null> => null)
const publish = vi.fn()
vi.mock('@shared/lib/proxy/token-store', () => ({
  validateProxyToken: (t: string) => validateProxyToken(t),
}))
vi.mock('@shared/lib/notifications/global-feed', () => ({
  globalFeed: { publish: (...args: unknown[]) => publish(...args) },
}))
const isActive = vi.fn((_sessionId: string) => false)
const isStreamSubscribed = vi.fn((_sessionId: string) => false)
const getActor = vi.fn((_slug: string) => ({
  sessions: {
    live: async (sessionId: string) => ({ isActive: isActive(sessionId), streamAttached: isStreamSubscribed(sessionId) }),
  },
}))
vi.mock('@shared/lib/agent-actor', () => ({
  agents: { require: (slug: string) => getActor(slug) },
}))
const captureException = vi.fn()
vi.mock('@shared/lib/error-reporting', () => ({
  captureException: (...args: unknown[]) => captureException(...args),
}))
vi.mock('@shared/lib/config/settings', () => ({
  getSettings: () => ({ container: { containerRunner: 'apple-container' } }),
}))
const syncAgentIdentityFromWorkspace = vi.fn(async (_slug: string): Promise<Array<'name' | 'description'>> => [])
vi.mock('@shared/lib/services/agent-service', () => ({
  syncAgentIdentityFromWorkspace: (slug: string) => syncAgentIdentityFromWorkspace(slug),
}))
const logAuditEvent = vi.fn(async (_params: unknown) => undefined)
vi.mock('@shared/lib/services/audit-log-service', () => ({
  logAuditEvent: (params: unknown) => logAuditEvent(params),
}))
const markDashboardChange = vi.fn(async (_mark: unknown): Promise<boolean> => true)
vi.mock('@shared/lib/dashboard-requests/service', () => ({
  markDashboardChange: (mark: unknown) => markDashboardChange(mark),
  publishDashboardRequestsChanged: (ref: { agentSlug: string; dashboardSlug: string }) => publish({ type: 'dashboard_requests_changed', ...ref }),
}))

import agentBootstrap from './agent-bootstrap'
import { setBootstrapEnv, clearBootstrapEnv, resetBootstrapEnvStoreForTests } from '@shared/lib/container/agent-bootstrap-env-store'

function get(path: string, headers: Record<string, string> = {}) {
  return agentBootstrap.request(path, { headers })
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return agentBootstrap.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  validateProxyToken.mockReset().mockResolvedValue(null)
  publish.mockReset()
  captureException.mockReset()
  isActive.mockReset().mockReturnValue(false)
  isStreamSubscribed.mockReset().mockReturnValue(false)
  syncAgentIdentityFromWorkspace.mockReset().mockResolvedValue([])
  logAuditEvent.mockReset()
  markDashboardChange.mockReset().mockResolvedValue(true)
  resetBootstrapEnvStoreForTests()
})

describe('GET /:agentSlug/env', () => {
  it('returns the stashed env for a valid token matching the agent', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    setBootstrapEnv('agent-1', { FOO: 'bar', PROXY_TOKEN: 'synth_x' })
    const res = await get('/agent-1/env', { Authorization: 'Bearer synth_x' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ env: { FOO: 'bar', PROXY_TOKEN: 'synth_x' } })
  })

  it('401 when the Authorization header is missing', async () => {
    setBootstrapEnv('agent-1', { FOO: 'bar' })
    expect((await get('/agent-1/env')).status).toBe(401)
  })

  it('401 when the token is invalid', async () => {
    validateProxyToken.mockResolvedValue(null)
    setBootstrapEnv('agent-1', { FOO: 'bar' })
    expect((await get('/agent-1/env', { Authorization: 'Bearer nope' })).status).toBe(401)
  })

  it('403 when the token resolves to a different agent', async () => {
    validateProxyToken.mockResolvedValue('agent-2')
    setBootstrapEnv('agent-1', { FOO: 'bar' })
    expect((await get('/agent-1/env', { Authorization: 'Bearer synth_other' })).status).toBe(403)
  })

  it('404 when no env is stashed', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    expect((await get('/agent-1/env', { Authorization: 'Bearer synth_x' })).status).toBe(404)
  })

  it('is re-fetchable: a retried boot fetch still gets the env', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    setBootstrapEnv('agent-1', { FOO: 'bar' })
    expect((await get('/agent-1/env', { Authorization: 'Bearer synth_x' })).status).toBe(200)
    expect((await get('/agent-1/env', { Authorization: 'Bearer synth_x' })).status).toBe(200)
  })

  it('404 once the env is cleared on agent teardown', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    setBootstrapEnv('agent-1', { FOO: 'bar' })
    expect((await get('/agent-1/env', { Authorization: 'Bearer synth_x' })).status).toBe(200)
    clearBootstrapEnv('agent-1')
    expect((await get('/agent-1/env', { Authorization: 'Bearer synth_x' })).status).toBe(404)
  })
})

describe('POST /:agentSlug/events/dashboard-screenshot-ready', () => {
  it('broadcasts an authenticated screenshot event to renderer clients', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post(
      '/agent-1/events/dashboard-screenshot-ready',
      { dashboardSlug: 'sales-dashboard' },
      { Authorization: 'Bearer synth_x' },
    )

    expect(res.status).toBe(204)
    expect(publish).toHaveBeenCalledWith({
      type: 'dashboard_screenshot_ready',
      agentSlug: 'agent-1',
      dashboardSlug: 'sales-dashboard',
    })
  })

  it('rejects a token belonging to another agent', async () => {
    validateProxyToken.mockResolvedValue('agent-2')

    const res = await post(
      '/agent-1/events/dashboard-screenshot-ready',
      { dashboardSlug: 'sales-dashboard' },
      { Authorization: 'Bearer synth_other' },
    )

    expect(res.status).toBe(403)
    expect(publish).not.toHaveBeenCalled()
  })

  it('rejects unsafe dashboard slugs', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post(
      '/agent-1/events/dashboard-screenshot-ready',
      { dashboardSlug: '../sales' },
      { Authorization: 'Bearer synth_x' },
    )

    expect(res.status).toBe(400)
    expect(publish).not.toHaveBeenCalled()
  })
})

describe('POST /:agentSlug/events/dashboard-status-changed', () => {
  it('broadcasts an authenticated status event to renderer clients', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post(
      '/agent-1/events/dashboard-status-changed',
      { dashboardSlug: 'sales-dashboard', status: 'running' },
      { Authorization: 'Bearer synth_x' },
    )

    expect(res.status).toBe(204)
    expect(publish).toHaveBeenCalledWith({
      type: 'dashboard_status_changed',
      agentSlug: 'agent-1',
      dashboardSlug: 'sales-dashboard',
      status: 'running',
    })
  })

  it('rejects a token belonging to another agent', async () => {
    validateProxyToken.mockResolvedValue('agent-2')

    const res = await post(
      '/agent-1/events/dashboard-status-changed',
      { dashboardSlug: 'sales-dashboard', status: 'running' },
      { Authorization: 'Bearer synth_other' },
    )

    expect(res.status).toBe(403)
    expect(publish).not.toHaveBeenCalled()
  })

  it('rejects non-terminal statuses', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post(
      '/agent-1/events/dashboard-status-changed',
      { dashboardSlug: 'sales-dashboard', status: 'starting' },
      { Authorization: 'Bearer synth_x' },
    )

    expect(res.status).toBe(400)
    expect(publish).not.toHaveBeenCalled()
  })

  it('rejects unsafe dashboard slugs', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post(
      '/agent-1/events/dashboard-status-changed',
      { dashboardSlug: '../sales', status: 'running' },
      { Authorization: 'Bearer synth_x' },
    )

    expect(res.status).toBe(400)
    expect(publish).not.toHaveBeenCalled()
  })
})

describe('POST /:agentSlug/events/agent-identity-changed', () => {
  it('reads the identity back, then tells renderers and audits it as the agent\'s change', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    syncAgentIdentityFromWorkspace.mockResolvedValue(['description'])

    const res = await post('/agent-1/events/agent-identity-changed', {}, { Authorization: 'Bearer synth_x' })

    expect(res.status).toBe(204)
    expect(syncAgentIdentityFromWorkspace).toHaveBeenCalledWith('agent-1')
    expect(publish).toHaveBeenCalledWith({ type: 'agent_updated', agentSlug: 'agent-1' })
    expect(logAuditEvent).toHaveBeenCalledWith({
      userId: null,
      object: 'agent',
      objectId: 'agent-1',
      action: 'updated',
      details: { fields: ['description'], source: 'agent' },
    })
  })

  it('stays quiet when the file holds nothing new', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post('/agent-1/events/agent-identity-changed', {}, { Authorization: 'Bearer synth_x' })

    expect(res.status).toBe(204)
    expect(publish).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('rejects a token belonging to another agent', async () => {
    validateProxyToken.mockResolvedValue('agent-2')

    const res = await post('/agent-1/events/agent-identity-changed', {}, { Authorization: 'Bearer synth_other' })

    expect(res.status).toBe(403)
    expect(syncAgentIdentityFromWorkspace).not.toHaveBeenCalled()
  })
})

describe('POST /:agentSlug/events/undelivered-turn', () => {
  const report = {
    sessionId: 'session-1',
    resultSubtype: 'success',
    closeCode: 1006,
    closeReason: '',
    closedAt: '2026-09-29T17:00:00.000Z',
    msSinceClose: 4200,
    socketAgeMs: 900_000,
    idleMsBeforeClose: 120_000,
    socketError: 'ECONNRESET',
  }

  it('reports a turn the host is still stuck on', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    isActive.mockReturnValue(true)
    isStreamSubscribed.mockReturnValue(true)

    const res = await post('/agent-1/events/undelivered-turn', report, { Authorization: 'Bearer synth_x' })

    expect(res.status).toBe(204)
    expect(captureException).toHaveBeenCalledTimes(1)
    const [err, context] = captureException.mock.calls[0]
    expect((err as Error).message).toBe('Session turn ended after its stream socket dropped')
    expect(getActor).toHaveBeenCalledWith('agent-1')
    expect(isActive).toHaveBeenCalledWith('session-1')
    expect(context).toEqual({
      tags: {
        component: 'container',
        operation: 'undelivered-turn',
        containerRunner: 'apple-container',
        closeCode: '1006',
      },
      extra: {
        agentId: 'agent-1',
        sessionId: 'session-1',
        resultSubtype: 'success',
        closeReason: '',
        closedAt: '2026-09-29T17:00:00.000Z',
        msSinceClose: 4200,
        socketAgeMs: 900_000,
        idleMsBeforeClose: 120_000,
        socketError: 'ECONNRESET',
      },
    })
  })

  it.each([
    { active: false, subscribed: true },
    { active: true, subscribed: false },
    { active: false, subscribed: false },
  ])('does not report when the host is not stuck (%j)', async ({ active, subscribed }) => {
    validateProxyToken.mockResolvedValue('agent-1')
    isActive.mockReturnValue(active)
    isStreamSubscribed.mockReturnValue(subscribed)

    const res = await post('/agent-1/events/undelivered-turn', report, { Authorization: 'Bearer synth_x' })

    expect(res.status).toBe(204)
    expect(captureException).not.toHaveBeenCalled()
  })

  it('accepts a report from an older agent image without the socket details', async () => {
    validateProxyToken.mockResolvedValue('agent-1')
    isActive.mockReturnValue(true)
    isStreamSubscribed.mockReturnValue(true)

    const res = await post(
      '/agent-1/events/undelivered-turn',
      { sessionId: 'session-1', resultSubtype: 'success', closeCode: 1006, closeReason: '', msSinceClose: 4200 },
      { Authorization: 'Bearer synth_x' },
    )

    expect(res.status).toBe(204)
    expect(captureException).toHaveBeenCalledTimes(1)
  })

  it('rejects a token belonging to another agent', async () => {
    validateProxyToken.mockResolvedValue('agent-2')

    const res = await post('/agent-1/events/undelivered-turn', report, { Authorization: 'Bearer synth_other' })

    expect(res.status).toBe(403)
    expect(captureException).not.toHaveBeenCalled()
  })

  it('rejects a malformed report', async () => {
    validateProxyToken.mockResolvedValue('agent-1')

    const res = await post('/agent-1/events/undelivered-turn', { sessionId: 'session-1' }, { Authorization: 'Bearer synth_x' })

    expect(res.status).toBe(400)
    expect(captureException).not.toHaveBeenCalled()
  })
})

describe('POST /:agentSlug/events/dashboard-change-marked', () => {
  const PATH = '/agent-a/events/dashboard-change-marked'
  const MARK = { dashboardSlug: 'revenue', sessionId: 'session-1', selector: '#chart', note: 'Each bar is now split by region.' }
  const AUTH = { Authorization: 'Bearer good' }

  it('takes a mark only from the agent\'s own container', async () => {
    expect((await post(PATH, MARK)).status).toBe(401)
    expect((await post(PATH, MARK, { Authorization: 'Bearer bad' })).status).toBe(401)
    validateProxyToken.mockResolvedValue('agent-b')
    expect((await post(PATH, MARK, AUTH)).status).toBe(403)
    expect(markDashboardChange).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('stores the mark on the calling session\'s work and tells open dashboards', async () => {
    validateProxyToken.mockResolvedValue('agent-a')
    isActive.mockReturnValue(true)
    const res = await post(PATH, MARK, AUTH)
    expect(res.status).toBe(204)
    expect(markDashboardChange).toHaveBeenCalledWith({ agentSlug: 'agent-a', ...MARK })
    expect(publish).toHaveBeenCalledWith({ type: 'dashboard_requests_changed', agentSlug: 'agent-a', dashboardSlug: 'revenue' })
  })

  it('refuses a mark that is not one', async () => {
    validateProxyToken.mockResolvedValue('agent-a')
    for (const bad of [{ ...MARK, dashboardSlug: '../etc' }, { ...MARK, selector: '' }, { ...MARK, note: 'x'.repeat(201) }, { ...MARK, sessionId: undefined }, null]) {
      expect((await post(PATH, bad, AUTH)).status).toBe(400)
    }
    expect(markDashboardChange).not.toHaveBeenCalled()
  })

  it('refuses a mark for a session that is not at work: a made-up id, or one whose turn is over', async () => {
    validateProxyToken.mockResolvedValue('agent-a')
    isActive.mockReturnValue(false)
    expect((await post(PATH, MARK, AUTH)).status).toBe(409)
    expect(isActive).toHaveBeenCalledWith('session-1')
    expect(markDashboardChange).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('tells the tool when the mark was not taken, and tells no dashboard', async () => {
    validateProxyToken.mockResolvedValue('agent-a')
    isActive.mockReturnValue(true)
    markDashboardChange.mockResolvedValue(false)
    expect((await post(PATH, MARK, AUTH)).status).toBe(409)
    expect(publish).not.toHaveBeenCalled()
  })

  it('reports a failure with the agent and dashboard, never the note', async () => {
    validateProxyToken.mockResolvedValue('agent-a')
    isActive.mockReturnValue(true)
    markDashboardChange.mockRejectedValue(new Error('database is locked'))
    expect((await post(PATH, MARK, AUTH)).status).toBe(500)
    expect(captureException).toHaveBeenCalledOnce()
    expect(captureException.mock.calls[0][1]).toEqual({ tags: { service: 'dashboard-requests', operation: 'mark' }, extra: { agentId: 'agent-a', dashboardSlug: 'revenue' } })
    expect(publish).not.toHaveBeenCalled()
  })
})
