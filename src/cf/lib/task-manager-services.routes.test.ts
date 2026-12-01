/**
 * Integration routes served in an isolate that is not the task manager object, with Cloudflare's
 * connections installed. The integration manager here answers only while the object serves a
 * call: a route that reaches it any other way fails, as it would against a manager that never started.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { captureException } from '@shared/lib/error-reporting'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { IntegrationPolicyError } from '@shared/lib/agent-integrations/errors'

let handle: TestDatabase
let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

const object = vi.hoisted(() => ({ serving: 0, calls: [] as string[] }))
vi.mock('../objects/cloudflare-task-manager', () => ({
  callServiceInTaskManager: async (_env: unknown, service: string, method: string, argsJson: string) => {
    object.calls.push(`${service}.${method}`)
    object.serving++
    try {
      return await (await import('./task-manager-services')).serveServiceCall(service, method, argsJson)
    } finally {
      object.serving--
    }
  },
}))
const manager = vi.hoisted(() => {
  const inObject = () => {
    if (!object.serving) throw new Error('The integration manager was called outside the task manager object')
  }
  const execute = vi.fn(async (_input: unknown, _invocation?: unknown): Promise<unknown> => {
    inObject()
    return { done: true }
  })
  return {
    execute,
    pauseIntegration: vi.fn(async (_id: string) => inObject()),
    getConnector: vi.fn((_id: string) => {
      inObject()
      return { getTools: () => [{ name: 'join', exposure: 'both', description: '', inputSchema: {}, execute }] }
    }),
  }
})
vi.mock('@shared/lib/agent-integrations/agent-integration-manager', () => ({ agentIntegrationManager: manager }))
vi.mock('../../api/middleware/auth', () => ({
  getAuthorizedAgentRole: () => 'owner',
  hasMinRole: () => true,
  Authenticated: () => async (_c: unknown, next: () => Promise<void>) => next(),
  AgentRead: () => async (_c: unknown, next: () => Promise<void>) => next(),
  AgentUser: () => async (_c: unknown, next: () => Promise<void>) => next(),
  AgentAdmin: () => async (_c: unknown, next: () => Promise<void>) => next(),
  ResolveAgent: () => async (_c: unknown, next: () => Promise<void>) => next(), getAgentId: () => 'agent',
  EntityAgentRole: (options: { lookupFn: (id: string) => Promise<unknown>; contextKey: string }) => () => async (c: any, next: () => Promise<void>) => {
    const row = await options.lookupFn(c.req.param('integrationId'))
    if (!row) return c.json({ error: 'Not found' }, 404)
    c.set(options.contextKey, row); await next()
  },
}))
vi.mock('@shared/lib/auth/config', () => ({ getCurrentUserId: () => 'owner' }))
vi.mock('@shared/lib/services/audit-log-service', () => ({ logAuditEvent: vi.fn(async () => {}) }))

import { setIntegrationConnections } from '@shared/lib/agent-integrations/integration-connections'
import { agentIntegrationRegistry } from '@shared/lib/agent-integrations/registry'
import { createAgentIntegration } from '@shared/lib/services/agent-integration-service'
import router from '../../api/routes/agent-integrations'
import { cloudflareIntegrationConnections } from './task-manager-services'

agentIntegrationRegistry.register({
  definition: { provider: 'test-meeting', name: 'Meeting', family: 'meeting', managementAccess: 'owner', capabilities: [], settings: [], setup: { kind: 'test', credentialFields: [] } },
  policy: { isAllowed: async () => true, sessionPolicy: () => ({ name: 'Meeting', metadata: {} }) },
  setup: { prepare: async () => ({ config: {} }) },
  create: async () => { throw new Error('not needed') },
  serialize: row => ({ ...row, config: undefined, settings: {}, hasCredentials: true }),
})
const app = new Hono().route('/api/agent-integrations', router)
const json = { 'Content-Type': 'application/json' }
const integration = () => createAgentIntegration({ agentSlug: 'agent', provider: 'test-meeting', config: {} })

beforeAll(() => setIntegrationConnections(cloudflareIntegrationConnections({} as Parameters<typeof cloudflareIntegrationConnections>[0])))
afterAll(() => setIntegrationConnections(null))
beforeEach(async () => {
  vi.clearAllMocks()
  object.calls.length = 0
  handle = await createTestDatabase()
  testDb = handle.db
})
afterEach(async () => { await handle.close() })

describe('integration routes in an isolate that does not hold the connections', () => {
  it("run a tool on the task manager object's connection", async () => {
    const id = await integration()
    const res = await app.request(`/api/agent-integrations/${id}/tools/join`, { method: 'POST', headers: json, body: JSON.stringify({ input: { meetingUrl: 'x' } }) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ result: { done: true } })
    expect(object.calls).toEqual(['integrations.ensureConnected', 'integrations.hasTool', 'integrations.runTool'])
    expect(manager.execute).toHaveBeenCalledExactlyOnceWith({ meetingUrl: 'x' }, { source: 'management', userId: 'owner' })
  })

  it("answer a tool's refusal with 400 and its message, and anything else as a reported fault", async () => {
    const id = await integration()
    const invoke = () => app.request(`/api/agent-integrations/${id}/tools/join`, { method: 'POST', headers: json, body: '{}' })
    manager.execute.mockRejectedValueOnce(new IntegrationPolicyError('The agent is not in a meeting right now.'))
    const refused = await invoke()
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'The agent is not in a meeting right now.' })
    expect(captureException).not.toHaveBeenCalled()

    class UpstreamError extends Error {}
    manager.execute.mockRejectedValueOnce(new UpstreamError('Recall.ai request failed (500)'))
    const failed = await invoke()
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'Recall.ai request failed (500)' })
    expect(captureException).toHaveBeenCalledOnce()
  })

  it('pause an integration on the task manager object', async () => {
    const id = await integration()
    const res = await app.request(`/api/agent-integrations/${id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ status: 'paused' }) })
    expect(res.status).toBe(200)
    expect(object.calls).toEqual(['integrations.pauseIntegration'])
    expect(manager.pauseIntegration).toHaveBeenCalledExactlyOnceWith(id)
  })
})
