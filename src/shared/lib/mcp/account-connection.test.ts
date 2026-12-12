// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase
const tokenEndpoint = vi.hoisted(() => vi.fn<(body: URLSearchParams) => Promise<Response>>())

vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('./mcp-safe-fetch', () => ({
  mcpSafeFetch: (_url: string, init: { body: URLSearchParams }) => tokenEndpoint(init.body),
}))
vi.mock('../services/connection-sync-service', () => ({ resumeMcpReauthWaits: vi.fn(async () => {}) }))

import { resolveAccountMcpConnection } from './account-connection'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function server() {
  const [row] = await testDb.select().from(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1'))
  return row
}

/** A fresh copy of the module, as in another process, sharing the database and AppState. */
async function otherProcess(): Promise<typeof import('./account-connection')> {
  vi.resetModules()
  return import('./account-connection')
}

/** Two connections that find the token expired, in one process or in two. */
async function twoConnections(processes: 'one process' | 'two processes') {
  const first = processes === 'one process' ? { resolveAccountMcpConnection } : await otherProcess()
  const second = processes === 'one process' ? first : await otherProcess()
  return [
    (await first.resolveAccountMcpConnection('support-desk', 'mcp-1'))!,
    (await second.resolveAccountMcpConnection('support-desk', 'mcp-1'))!,
  ]
}

/** The token endpoint answers only when the test says so. */
function answerWhenTold(response: () => Response): () => void {
  const answers: Array<() => void> = []
  tokenEndpoint.mockImplementation(async () => {
    await new Promise<void>(resolve => answers.push(resolve))
    return response()
  })
  return () => answers.forEach(answer => answer())
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  tokenEndpoint.mockReset()
  const now = new Date()
  await testDb.insert(schema.remoteMcpServers).values({
    id: 'mcp-1', name: 'Tracker', url: 'https://mcp.example.com', authType: 'oauth',
    accessToken: 'access-1', refreshToken: 'refresh-1', tokenExpiresAt: new Date(Date.now() - 1000),
    oauthTokenEndpoint: 'https://auth.example.com/token', oauthClientId: 'client-1',
    status: 'active', createdAt: now, updatedAt: now,
  })
  await testDb.insert(schema.agentRemoteMcps).values({ id: 'link-1', agentSlug: 'support-desk', remoteMcpId: 'mcp-1', createdAt: now })
})

afterEach(() => handle.close())

describe('refreshing an expired remote MCP token', () => {
  it.each(['one process', 'two processes'] as const)('refreshes once when connections in %s find the token expired together', async (processes) => {
    const [first, second] = await twoConnections(processes)
    const answer = answerWhenTold(() => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    const requests = [first.authorization()]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    requests.push(second.authorization())
    await pause(150)
    answer()

    expect(await Promise.all(requests)).toEqual([{ ok: true, accessToken: 'access-2' }, { ok: true, accessToken: 'access-2' }])
    expect(tokenEndpoint).toHaveBeenCalledOnce()
    expect(tokenEndpoint.mock.calls[0][0].get('refresh_token')).toBe('refresh-1')
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('asks for a reconnect without a second refresh when the server refuses the first', async () => {
    const [first, second] = await twoConnections('two processes')
    const answer = answerWhenTold(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))

    const requests = [first.authorization()]
    await vi.waitFor(() => expect(tokenEndpoint).toHaveBeenCalledOnce())
    requests.push(second.authorization())
    await pause(150)
    answer()

    expect(await Promise.all(requests)).toEqual([{ ok: false }, { ok: false }])
    expect(tokenEndpoint).toHaveBeenCalledOnce()
    expect(await server()).toMatchObject({ status: 'auth_required', refreshToken: 'refresh-1' })
  })

  it('stores the new tokens when nothing else refreshed', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('asks for a reconnect when the server refuses the refresh', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))

    expect(await connection.authorization()).toEqual({ ok: false })
    expect(await server()).toMatchObject({ status: 'auth_required', refreshToken: 'refresh-1' })
  })

  it.each([
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a server error', () => Promise.resolve(Response.json({ error: 'server_error' }, { status: 503 }))],
  ])('stays connected after %s and refreshes on the next request', async (_failure, unanswered) => {
    tokenEndpoint.mockImplementationOnce(unanswered)
    const first = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await first.authorization()).toEqual({ ok: false, reason: 'refresh_unavailable' })
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-1', refreshToken: 'refresh-1' })

    tokenEndpoint.mockResolvedValueOnce(Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    const next = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    expect(await next.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(tokenEndpoint).toHaveBeenCalledTimes(2)
    expect(tokenEndpoint.mock.calls[1][0].get('refresh_token')).toBe('refresh-1')
    expect(await server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })
})
