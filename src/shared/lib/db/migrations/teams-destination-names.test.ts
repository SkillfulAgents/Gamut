// @libsql-must-pass
import { sql } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { migrateFromBundle } from '../open-database'
import { chatIntegrationAccess, teamsCards, teamsConversationReferences } from '../schema'
import { createTestDatabase, type TestDatabase } from '../testing/create-test-database'
import { migrationBundle } from './bundle'

let handle: TestDatabase
afterEach(async () => { await handle?.close() })

// Both previews had the same card table. Only some already had a destination name.
const previewTables = [
  `CREATE TABLE teams_cards (
    token text PRIMARY KEY NOT NULL, integration_id text NOT NULL REFERENCES chat_integrations(id) ON DELETE CASCADE,
    external_id text NOT NULL, request_id text, respondent_id text NOT NULL, activity_id text, payload text NOT NULL, created_at integer NOT NULL
  )`,
  `CREATE TABLE teams_conversation_references (
    integration_id text NOT NULL REFERENCES chat_integrations(id) ON DELETE CASCADE, external_id text NOT NULL,
    tenant_id text NOT NULL, app_id text NOT NULL, service_url text NOT NULL, conversation_id text NOT NULL, team_id text,
    scope_id text NOT NULL, scope_type text NOT NULL, thread_root text, originator_id text NOT NULL,
    PRIMARY KEY(integration_id, external_id)
  )`,
]

const tablesOnlyTimestamp = 1795633431180
const completedPreviewTimestamp = 1795633500528

it.each([
  { folderMillis: 1795226412420, hasName: true }, // before main's OAuth migrations
  { folderMillis: tablesOnlyTimestamp, hasName: false },
])('preserves Teams destinations, pending cards and Telegram approvals from preview $folderMillis', async ({ folderMillis, hasName }) => {
  handle = await createTestDatabase({ migrations: [
    ...migrationBundle.filter(m => m.folderMillis < folderMillis),
    { folderMillis, bps: true, hash: 'a77', sql: previewTables },
  ] })
  const db = handle.db
  await db.run(sql`INSERT INTO chat_integrations (id, agent_slug, provider, config, created_at, updated_at) VALUES
    ('teams-a', 'support', 'teams', '{}', 1, 1),
    ('teams-b', 'release', 'teams', '{}', 1, 1),
    ('telegram', 'support', 'telegram', '{}', 1, 1)`)
  await db.run(sql`INSERT INTO teams_conversation_references
    (integration_id, external_id, tenant_id, app_id, service_url, conversation_id, team_id, scope_id, scope_type, originator_id) VALUES
    ('teams-a', 'channel', 'tenant-a', 'app-a', 'https://service.test', 'channel', 'team-a', 'channel', 'channel', 'sender'),
    ('teams-a', 'personal', 'tenant-a', 'app-a', 'https://service.test', 'personal', NULL, 'personal', 'personal', 'sender'),
    ('teams-b', 'channel', 'tenant-b', 'app-b', 'https://service.test', 'channel', 'team-b', 'channel', 'channel', 'sender')`)
  if (hasName) {
    await db.run(sql`ALTER TABLE teams_conversation_references ADD COLUMN display_name text`)
    await db.run(sql`UPDATE teams_conversation_references SET display_name = 'Renamed channel' WHERE team_id = 'team-a'`)
  }
  await db.run(sql`INSERT INTO teams_cards (token, integration_id, external_id, request_id, respondent_id, payload, created_at)
    VALUES ('pending-card', 'teams-a', 'personal', 'question', 'sender', '{}', 1)`)
  await db.run(sql`INSERT INTO chat_integration_access
    (id, integration_id, external_chat_id, status, title, first_user_name, requested_at, created_at, updated_at) VALUES
    ('a-channel', 'teams-a', 'channel', 'allowed', 'Support', 'Ada', 1, 1, 1),
    ('a-dm', 'teams-a', 'personal', 'pending', NULL, 'Ada', 1, 1, 1),
    ('b-channel', 'teams-b', 'channel', 'pending', NULL, 'Bob', 1, 1, 1),
    ('tg-dm', 'telegram', 'personal', 'denied', NULL, 'Charlie', 1, 1, 1)`)

  await migrateFromBundle(db)
  const refs = teamsConversationReferences
  expect(await db.select({ integration: refs.integrationId, chat: refs.externalId, team: refs.teamId, name: refs.displayName })
    .from(refs).orderBy(refs.integrationId, refs.externalId).all()).toEqual([
    { integration: 'teams-a', chat: 'channel', team: 'team-a', name: hasName ? 'Renamed channel' : 'Support' },
    { integration: 'teams-a', chat: 'personal', team: null, name: 'Ada' },
    { integration: 'teams-b', chat: 'channel', team: 'team-b', name: null },
  ])
  expect(await db.select({ id: chatIntegrationAccess.id, status: chatIntegrationAccess.status })
    .from(chatIntegrationAccess).all()).toEqual([{ id: 'tg-dm', status: 'denied' }])
  expect(await db.select({ token: teamsCards.token, request: teamsCards.requestId }).from(teamsCards).all())
    .toEqual([{ token: 'pending-card', request: 'question' }])
})

it('recognizes a database that already applied both preview migrations', async () => {
  const index = migrationBundle.findIndex(m => m.sql.some(s => s.includes('CREATE TABLE IF NOT EXISTS `teams_cards`')))
  expect(index).toBeGreaterThan(0)
  handle = await createTestDatabase({ migrations: [
    ...migrationBundle.slice(0, index),
    { folderMillis: tablesOnlyTimestamp, hash: 'a77', bps: true, sql: previewTables },
    { folderMillis: completedPreviewTimestamp, hash: 'a78', bps: true, sql: ['ALTER TABLE teams_conversation_references ADD COLUMN display_name text'] },
  ] })
  await migrateFromBundle(handle.db, migrationBundle.slice(0, index + 1))
  expect(await handle.db.all(sql`SELECT hash FROM __drizzle_migrations WHERE created_at >= ${tablesOnlyTimestamp} ORDER BY created_at`))
    .toEqual([{ hash: 'a77' }, { hash: 'a78' }])
})
