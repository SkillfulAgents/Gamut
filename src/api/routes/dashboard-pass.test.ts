// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { and, eq } from 'drizzle-orm'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { backgroundSettled } from '@shared/lib/background'
import { agentAcl, agents, authSession, user } from '@shared/lib/db/schema'

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
const proxy = vi.hoisted(() => ({
  proxyArtifactRequest: vi.fn(async (c: any, pass: unknown) => c.json({ path: c.req.path, pass })),
}))
vi.mock('./agents', () => proxy)

import dashboardPass from './dashboard-pass'
import { DASHBOARD_PASS_WINDOW_MS, mintDashboardPass } from '@shared/lib/dashboard-pass/dashboard-pass'

const app = new Hono().route('/api/d/:token', dashboardPass)

const mint = (now = Date.now()) => mintDashboardPass({ userId: 'alice', sessionId: 's-alice' }, 'agent', 'board', now)

beforeEach(async () => {
  vi.stubEnv('AUTH_MODE', 'true')
  handle = await createTestDatabase()
  proxy.proxyArtifactRequest.mockClear()
  await handle.db.insert(user).values({ id: 'alice', name: 'Alice', email: 'alice@example.com' }).run()
  await handle.db.insert(agents).values([
    { slug: 'agent', name: 'Agent', createdAt: new Date() },
    { slug: 'other', name: 'Other', createdAt: new Date() },
  ]).run()
  await handle.db.insert(agentAcl).values([
    { id: 'a1', userId: 'alice', agentSlug: 'agent', role: 'viewer', createdAt: new Date() },
    { id: 'a2', userId: 'alice', agentSlug: 'other', role: 'viewer', createdAt: new Date() },
  ]).run()
  await handle.db.insert(authSession).values({
    id: 's-alice', token: 't-alice', userId: 'alice', expiresAt: new Date(Date.now() + 86_400_000), updatedAt: new Date(),
  }).run()
})

afterEach(async () => {
  await backgroundSettled()
  await handle.close()
  vi.unstubAllEnvs()
})

describe('a dashboard pass', () => {
  it('serves its own dashboard sandboxed, with the pass kept in the public path', async () => {
    const pass = await mint()
    const res = await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/data.json`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts /)
    expect(res.headers.get('content-security-policy')).not.toContain('allow-same-origin')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const body = await res.json()
    expect(body.pass.prefix).toBe(`/api/d/${pass}`)
  })

  it('keeps the dashboard\'s own content security policy beside the sandbox', async () => {
    proxy.proxyArtifactRequest.mockImplementationOnce(async () => new Response('ok', { headers: { 'content-security-policy': "img-src 'self'" } }))
    const res = await app.request(`/api/d/${await mint()}/api/agents/agent/artifacts/board/`)
    expect(res.headers.get('content-security-policy')).toBe("img-src 'self', sandbox allow-scripts allow-forms allow-popups allow-downloads")
  })

  it('opens nothing else: another dashboard, another agent, or any other app route', async () => {
    const pass = await mint()
    for (const path of [
      '/api/agents/agent/artifacts/secrets/',
      '/api/agents/other/artifacts/board/',
      '/api/agents/agent/sessions',
    ]) {
      const res = await app.request(`/api/d/${pass}${path}`)
      expect(res.status, path).toBe(404)
    }
    for (const [method, path] of [
      ['POST', '/widget/refresh'], ['POST', '/wid%67et/refresh'], ['GET', '/widget/logs'], ['HEAD', '/logs'],
      ['POST', '/create'], ['POST', '/start'], ['DELETE', ''],
    ]) {
      const res = await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board${path}`, { method })
      expect(res.status, `${method} ${path}`).toBe(404)
    }
    expect(proxy.proxyArtifactRequest).not.toHaveBeenCalled()
    // The container sends these to the dashboard itself.
    expect((await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/create`)).status).toBe(200)
  })

  it('is the same URL within its window, valid through the next, and expired after', async () => {
    const start = Math.ceil(Date.now() / DASHBOARD_PASS_WINDOW_MS) * DASHBOARD_PASS_WINDOW_MS + DASHBOARD_PASS_WINDOW_MS
    const pass = await mint(start)
    expect(await mint(start + DASHBOARD_PASS_WINDOW_MS - 1)).toBe(pass)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(start + 2 * DASHBOARD_PASS_WINDOW_MS - 1)
      expect((await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/`)).status).toBe(200)
      vi.setSystemTime(start + 2 * DASHBOARD_PASS_WINDOW_MS)
      expect((await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/`)).status).toBe(401)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops working once its payload is edited, its session signs out, or its viewer loses the agent', async () => {
    const pass = await mint()
    const [encoded, signature] = pass.split('.')
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    const forged = `${Buffer.from(JSON.stringify({ ...payload, d: 'secrets' })).toString('base64url')}.${signature}`
    expect((await app.request(`/api/d/${forged}/api/agents/agent/artifacts/secrets/`)).status).toBe(401)

    await handle.db.delete(agentAcl).where(and(eq(agentAcl.userId, 'alice'), eq(agentAcl.agentSlug, 'agent'))).run()
    expect((await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/`)).status).toBe(403)

    await handle.db.delete(authSession).where(eq(authSession.id, 's-alice')).run()
    expect((await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/`)).status).toBe(401)
  })

  it('sends a pass opened as a page of its own to the dashboard wrapper', async () => {
    const pass = await mint()
    const res = await app.request(`/api/d/${pass}/api/agents/agent/artifacts/board/`, { headers: { 'sec-fetch-dest': 'document' } })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/api/agents/agent/artifacts/board/view')
  })

  it('answers a preflight from the origin-less page without checking the pass', async () => {
    const res = await app.request('/api/d/x/api/llm/v1/messages', { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST' } })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('loads the AI helper\'s SDK, which the page requests under its pass', async () => {
    const res = await app.request(`/api/d/${await mint()}/api/llm/anthropic-sdk.js`)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/api/llm/anthropic-sdk.js')
  })
})
