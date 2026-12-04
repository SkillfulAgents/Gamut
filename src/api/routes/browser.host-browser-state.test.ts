import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'

// ---------------------------------------------------------------------------
// /api/browser/host-browser-state — a container whose connection to its cloud
// browser dropped asks whether the provider's session still runs (a session
// the provider timed out is `ended`). The route answers for the token's agent
// only, and `unknown` wherever the provider cannot say.
// ---------------------------------------------------------------------------

const mockValidateProxyToken = vi.fn<(token: string) => Promise<string | null>>()
vi.mock('@shared/lib/proxy/token-store', () => ({
  validateProxyToken: (token: string) => mockValidateProxyToken(token),
}))

vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

let activeProvider: { sessionState?: (instanceId: string) => Promise<string> } | null = null
vi.mock('../../main/host-browser', () => ({
  getActiveProvider: () => activeProvider,
  setOnExternalClose: vi.fn(),
}))

vi.mock('@shared/lib/config/settings', () => ({
  getSettings: () => ({ app: {} }),
}))

vi.mock('@shared/lib/container/container-host', async () => {
  const { hostFromManagerMock } = await import('@shared/lib/agent-actor/testing/host-from-manager-mock')
  return { containerHost: hostFromManagerMock({ getClient: () => ({ fetch: vi.fn() }) }) }
})

// auth.ts dependencies — the REAL IsAgent() binds the token to its agent.
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => false }))
vi.mock('@shared/lib/platform-attribution', () => ({
  runWithRequestUser: (_id: string, fn: () => unknown) => fn(),
  runWithOptionalUser: (_id: string | null | undefined, fn: () => unknown) => fn(),
}))
vi.mock('@shared/lib/db', () => ({ db: {} }))
vi.mock('@shared/lib/db/schema', () => ({
  agentAcl: {}, connectedAccounts: {}, remoteMcpServers: {}, notifications: {},
}))

// Import after mocks.
import browser from './browser'

function post(body: unknown) {
  const app = new Hono()
  app.route('/api/browser', browser)
  return app.request('http://localhost/api/browser/host-browser-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-a-token' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  activeProvider = null
  mockValidateProxyToken.mockResolvedValue('agent-a')
})

describe('POST /api/browser/host-browser-state', () => {
  it('answers what the provider says of the token agent\'s session', async () => {
    const sessionState = vi.fn(async () => 'ended')
    activeProvider = { sessionState }

    const res = await post({ agentId: 'agent-a' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ state: 'ended' })
    expect(sessionState).toHaveBeenCalledWith('agent-a')
  })

  it('cannot tell without a provider, or for one that keeps no sessions (Chrome on the host)', async () => {
    expect(await (await post({})).json()).toEqual({ state: 'unknown' })

    activeProvider = {}
    expect(await (await post({})).json()).toEqual({ state: 'unknown' })
  })

  it('refuses to answer for another agent', async () => {
    const sessionState = vi.fn(async () => 'running')
    activeProvider = { sessionState }

    const res = await post({ agentId: 'agent-b' })

    expect(res.status).toBe(403)
    expect(sessionState).not.toHaveBeenCalled()
  })
})
