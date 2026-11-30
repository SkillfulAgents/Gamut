import { beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { eq } from 'drizzle-orm'
import * as schema from '@shared/lib/db/schema'

let testDb: ReturnType<typeof drizzle>
const tokenEndpoint = vi.hoisted(() => vi.fn<(body: URLSearchParams) => Promise<Response>>())

vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('./mcp-safe-fetch', () => ({
  mcpSafeFetch: (_url: string, init: { body: URLSearchParams }) => tokenEndpoint(init.body),
}))
vi.mock('../services/connection-sync-service', () => ({ resumeMcpReauthWaits: vi.fn(async () => {}) }))

import { resolveAccountMcpConnection } from './account-connection'

const HOUR = 3_600_000

function server() {
  return testDb.select().from(schema.remoteMcpServers).where(eq(schema.remoteMcpServers.id, 'mcp-1')).get()!
}

/** Another process refreshes first: the server rotates the refresh token, and that process stores both new tokens. */
function storeRefreshFromAnotherProcess() {
  testDb.update(schema.remoteMcpServers).set({
    accessToken: 'access-2', refreshToken: 'refresh-2', tokenExpiresAt: new Date(Date.now() + HOUR), updatedAt: new Date(),
  }).where(eq(schema.remoteMcpServers.id, 'mcp-1')).run()
}

beforeEach(() => {
  testDb = drizzle(new Database(':memory:'), { schema })
  migrate(testDb, { migrationsFolder: 'src/shared/lib/db/migrations' })
  tokenEndpoint.mockReset()
  const now = new Date()
  testDb.insert(schema.remoteMcpServers).values({
    id: 'mcp-1', name: 'Tracker', url: 'https://mcp.example.com', authType: 'oauth',
    accessToken: 'access-1', refreshToken: 'refresh-1', tokenExpiresAt: new Date(Date.now() - 1000),
    oauthTokenEndpoint: 'https://auth.example.com/token', oauthClientId: 'client-1',
    status: 'active', createdAt: now, updatedAt: now,
  }).run()
  testDb.insert(schema.agentRemoteMcps).values({ id: 'link-1', agentSlug: 'support-desk', remoteMcpId: 'mcp-1', createdAt: now }).run()
})

describe('refreshing an expired remote MCP token', () => {
  it('uses the token another process stored when the server refuses the old refresh token', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockImplementation(async (body) => {
      expect(body.get('refresh_token')).toBe('refresh-1')
      storeRefreshFromAnotherProcess()
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    })

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(server()).toMatchObject({ status: 'active', accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('keeps the token another process stored meanwhile when both refreshes succeed', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockImplementation(async () => {
      storeRefreshFromAnotherProcess()
      return Response.json({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 3600 })
    })

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-2' })
    expect(server()).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('stores the new tokens when nothing else refreshed', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 3600 }))

    expect(await connection.authorization()).toEqual({ ok: true, accessToken: 'access-3' })
    expect(server()).toMatchObject({ status: 'active', accessToken: 'access-3', refreshToken: 'refresh-3' })
  })

  it('asks for a reconnect when the server refuses and nothing else refreshed', async () => {
    const connection = (await resolveAccountMcpConnection('support-desk', 'mcp-1'))!
    tokenEndpoint.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))

    expect(await connection.authorization()).toEqual({ ok: false })
    expect(server()).toMatchObject({ status: 'auth_required', refreshToken: 'refresh-1' })
  })
})
