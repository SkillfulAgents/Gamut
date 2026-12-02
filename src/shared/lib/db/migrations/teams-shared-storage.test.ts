// @libsql-must-pass
import { sql } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { migrateFromBundle } from '../open-database'
import { createTestDatabase, type TestDatabase } from '../testing/create-test-database'
import { migrationBundle } from './bundle'
import journal from './meta/_journal.json'

let handle: TestDatabase
afterEach(async () => { await handle?.close() })

it('preserves existing chat installations and sessions when adding provider data', async () => {
  const migration = journal.entries.find(entry => entry.tag === '0077_chat_provider_data')!
  handle = await createTestDatabase({ migrations: migrationBundle.filter(entry => entry.folderMillis < migration.when) })
  const { db } = handle
  await db.run(sql`INSERT INTO chat_integrations (id, agent_slug, provider, config, created_at, updated_at)
    VALUES ('integration', 'support', 'slack', '{}', 1, 1)`)
  await db.run(sql`INSERT INTO chat_integration_sessions (id, integration_id, external_chat_id, session_id, created_at, updated_at)
    VALUES ('mapping', 'integration', 'C123', 'session', 1, 1)`)

  await migrateFromBundle(db)

  expect(await db.get(sql`SELECT provider, config, provider_data FROM chat_integrations WHERE id = 'integration'`))
    .toEqual({ provider: 'slack', config: '{}', provider_data: null })
  expect(await db.get(sql`SELECT external_chat_id, session_id, provider_data FROM chat_integration_sessions WHERE id = 'mapping'`))
    .toEqual({ external_chat_id: 'C123', session_id: 'session', provider_data: null })
})

it('adds only shared columns on a fresh installation', async () => {
  handle = await createTestDatabase()
  expect(await handle.db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE 'teams_%'`)).toEqual([])
  for (const table of ['chat_integrations', 'chat_integration_sessions']) {
    expect(await handle.db.get(sql`SELECT name FROM pragma_table_info(${table}) WHERE name = 'provider_data'`)).toEqual({ name: 'provider_data' })
  }
})
