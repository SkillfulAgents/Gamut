import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as path from 'path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../db/schema'

let testDb: ReturnType<typeof drizzle>
let testSqlite: InstanceType<typeof Database>

vi.mock('../db', () => ({
  get db() { return testDb },
}))

import { MAX_CONNECTION_NAMES, listConnectionNamesByAgents } from './agent-connection-names'

const NOW = new Date('2026-12-01T00:00:00Z')

function seed() {
  testDb.insert(schema.connectedAccounts).values([
    { id: 'acc-gmail', providerConnectionId: 'pc-1', toolkitSlug: 'gmail', displayName: 'ops@example.com', createdAt: NOW, updatedAt: NOW },
    { id: 'acc-slack', providerConnectionId: 'pc-2', toolkitSlug: 'slack', displayName: 'Example workspace', createdAt: NOW, updatedAt: NOW },
  ]).run()
  testDb.insert(schema.agentConnectedAccounts).values([
    { id: 'l1', agentSlug: 'ops-bot', connectedAccountId: 'acc-gmail', createdAt: NOW },
    { id: 'l2', agentSlug: 'ops-bot', connectedAccountId: 'acc-slack', createdAt: NOW },
    { id: 'l3', agentSlug: 'not-asked', connectedAccountId: 'acc-gmail', createdAt: NOW },
  ]).run()
  testDb.insert(schema.remoteMcpServers).values([
    { id: 'mcp-sentry', name: 'Sentry', url: 'https://mcp.example.com/sentry', createdAt: NOW, updatedAt: NOW },
  ]).run()
  testDb.insert(schema.agentRemoteMcps).values([
    { id: 'm1', agentSlug: 'ops-bot', remoteMcpId: 'mcp-sentry', createdAt: NOW },
  ]).run()
  testDb.insert(schema.chatIntegrations).values([
    { id: 'chat-telegram', agentSlug: 'ops-bot', provider: 'telegram', config: '{}', status: 'active', createdAt: NOW, updatedAt: NOW },
    { id: 'chat-slack', agentSlug: 'ops-bot', provider: 'slack', config: '{}', status: 'active', createdAt: NOW, updatedAt: NOW },
    { id: 'chat-teams', agentSlug: 'ops-bot', provider: 'teams', config: '{}', status: 'error', createdAt: NOW, updatedAt: NOW },
  ]).run()
}

describe('listConnectionNamesByAgents', () => {
  beforeEach(() => {
    testSqlite = new Database(':memory:')
    testDb = drizzle(testSqlite, { schema })
    migrate(testDb, { migrationsFolder: path.join(process.cwd(), 'src/shared/lib/db/migrations') })
    seed()
  })

  afterEach(() => {
    testSqlite?.close()
  })

  it('names the services, MCP servers and active chats of the asked agents, never the account itself', async () => {
    const names = await listConnectionNamesByAgents(['ops-bot', 'quiet-bot'])
    expect([...names.keys()]).toEqual(['ops-bot'])
    expect([...names.get('ops-bot')!].sort()).toEqual(['Gmail', 'Sentry', 'Slack', 'Telegram'])
  })

  it('keeps at most MAX_CONNECTION_NAMES names per agent', async () => {
    const extra = Array.from({ length: MAX_CONNECTION_NAMES + 3 }, (_, i) => `mcp-${i}`)
    testDb.insert(schema.remoteMcpServers).values(extra.map((id) => ({ id, name: `Server ${id}`, url: `https://mcp.example.com/${id}`, createdAt: NOW, updatedAt: NOW }))).run()
    testDb.insert(schema.agentRemoteMcps).values(extra.map((id) => ({ id: `link-${id}`, agentSlug: 'ops-bot', remoteMcpId: id, createdAt: NOW }))).run()
    expect((await listConnectionNamesByAgents(['ops-bot'])).get('ops-bot')).toHaveLength(MAX_CONNECTION_NAMES)
  })

  it('returns nothing for no agents', async () => {
    expect((await listConnectionNamesByAgents([])).size).toBe(0)
  })
})
