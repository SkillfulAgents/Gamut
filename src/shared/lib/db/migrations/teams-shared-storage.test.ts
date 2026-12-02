// @libsql-must-pass
import { eq, sql } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { teamsSessionCards } from '../../chat-integrations/teams-card-schema'
import { teamsInstallationDataSchema, teamsReferenceSchema } from '../../chat-integrations/teams-reference-schema'
import { migrateFromBundle } from '../open-database'
import { chatIntegrationAccess, chatIntegrationSessions, chatIntegrations } from '../schema'
import { createTestDatabase, type TestDatabase } from '../testing/create-test-database'
import { migrationBundle } from './bundle'

let handle: TestDatabase
afterEach(async () => { await handle?.close() })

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
const tablesOnly = 1795633431180
const completedPreview = 1795633500528

it.each([
  { when: 1795226412420, hasName: true }, // before main's OAuth migrations
  { when: tablesOnly, hasName: false },
  { when: completedPreview, hasName: true },
])('moves preview $when to shared storage and removes both dedicated tables', async ({ when, hasName }) => {
  handle = await createTestDatabase({ migrations: [
    ...migrationBundle.filter(m => m.folderMillis < when),
    { folderMillis: when, bps: true, hash: 'preview', sql: previewTables },
  ] })
  const db = handle.db
  const now = Date.now()
  const bot = { tenantId: '053769c5-8b92-4477-b995-762e82f02fff', appId: '96cab933-656a-4feb-9ff1-6581dc2a0dad' }
  const sender = '0bbdd2c1-ae48-4fdd-b932-0aa38f1d211f'
  const token = '72bf94e2-47c2-491f-9899-1ac02a594f6b'
  const serviceUrl = 'https://smba.trafficmanager.net/amer/'
  await db.run(sql`INSERT INTO chat_integrations (id, agent_slug, provider, config, created_at, updated_at) VALUES
    ('teams', 'support', 'teams', ${JSON.stringify(bot)}, 1, 1),
    ('slack', 'support', 'slack', '{}', 1, 1),
    ('telegram', 'support', 'telegram', '{}', 1, 1)`)
  await db.run(sql`INSERT INTO teams_conversation_references
    (integration_id, external_id, tenant_id, app_id, service_url, conversation_id, team_id, scope_id, scope_type, thread_root, originator_id) VALUES
    ('teams', 'channel', ${bot.tenantId.toUpperCase()}, ${bot.appId.toUpperCase()}, ${serviceUrl}, 'channel', 'team', 'channel', 'channel', NULL, ${sender}),
    ('teams', 'thread', ${bot.tenantId.toUpperCase()}, ${bot.appId.toUpperCase()}, ${serviceUrl}, 'channel;messageid=root', 'team', 'channel', 'channel', 'root', ${sender}),
    ('teams', 'dm', ${bot.tenantId.toUpperCase()}, ${bot.appId.toUpperCase()}, ${serviceUrl}, 'dm', NULL, 'dm', 'personal', NULL, ${sender}),
    ('teams', 'stale', ${bot.tenantId}, 'old-app', ${serviceUrl}, 'stale', 'stale-team', 'stale', 'channel', NULL, 'other')`)
  if (hasName) {
    await db.run(sql`ALTER TABLE teams_conversation_references ADD COLUMN display_name text`)
    await db.run(sql`UPDATE teams_conversation_references SET display_name = 'Renamed channel' WHERE team_id = 'team'`)
  }
  await db.run(sql`INSERT INTO chat_integration_sessions
    (id, integration_id, external_chat_id, session_id, display_name, archived_at, created_at, updated_at) VALUES
    ('t', 'teams', 'thread', 't1', 'Support', NULL, 1, 2),
    ('dm-old', 'teams', 'dm', 'dm1', 'Ada', 2, 1, 2),
    ('dm', 'teams', 'dm', 'dm2', 'Ada', NULL, 3, 3),
    ('stale', 'teams', 'stale', 'stale1', NULL, NULL, 1, 1),
    ('slack', 'slack', 'dm', 'slack1', NULL, NULL, 1, 1)`)
  const queued = { route: { action: 'run', externalId: 'channel' } }
  await db.run(sql`INSERT INTO integration_deliveries (id, integration_id, external_id, event_id, envelope, next_attempt_at, created_at, updated_at)
    VALUES ('delivery', 'teams', 'channel', 'event', ${JSON.stringify(queued)}, 1, 1, 1)`)
  const card = { kind: 'question', questions: [{ question: 'Continue?' }] }
  await db.run(sql`INSERT INTO teams_cards (token, integration_id, external_id, request_id, respondent_id, activity_id, payload, created_at) VALUES
    (${token}, 'teams', 'dm', 'question', ${sender}, 'message', ${JSON.stringify(card)}, ${now}),
    ('expired', 'teams', 'dm', 'older', 'sender', 'expired-message', ${JSON.stringify(card)}, 1)`)
  await db.run(sql`INSERT INTO chat_integration_access (id, integration_id, external_chat_id, status, requested_at, created_at, updated_at)
    VALUES ('old-gate', 'teams', 'dm', 'pending', 1, 1, 1), ('tg-gate', 'telegram', 'dm', 'denied', 1, 1, 1)`)

  await migrateFromBundle(db)
  await migrateFromBundle(db)
  expect(await db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE 'teams_%'`)).toEqual([])
  const [installation] = await db.select().from(chatIntegrations).where(eq(chatIntegrations.id, 'teams')).all()
  expect(teamsInstallationDataSchema.parse(JSON.parse(installation.providerData!))).toEqual({ ...bot, teams: [{ id: 'team', serviceUrl }] })
  const rows = await db.select().from(chatIntegrationSessions).all()
  const data = Object.fromEntries(rows.map(row => [row.id, row.providerData && JSON.parse(row.providerData)]))
  const dm = { ...bot, serviceUrl, conversationId: 'dm', scopeId: 'dm', scopeType: 'personal', originatorId: sender, displayName: 'Ada' }
  expect(teamsReferenceSchema.parse(data.dm.reference)).toEqual(dm)
  expect(teamsSessionCards.parse(data.dm.cards)).toEqual(data.dm.cards)
  expect(data).toEqual({
    'dm-old': { reference: dm },
    dm: { reference: dm, cards: { [token]: { card, createdAt: now, activityId: 'message', respondentId: sender, requestId: 'question' } } },
    t: { reference: { ...bot, serviceUrl, conversationId: 'channel;messageid=root', scopeId: 'channel', teamId: 'team',
      scopeType: 'channel', threadRoot: 'root', originatorId: sender, displayName: hasName ? 'Renamed channel' : 'Support' } },
    stale: null, slack: null,
  })
  const pending = await db.get<{ envelope: string }>(sql`SELECT envelope FROM integration_deliveries WHERE id = 'delivery'`)
  const { route } = JSON.parse(pending!.envelope)
  expect(route).toMatchObject(queued.route)
  expect(teamsReferenceSchema.parse(route.sessionReference)).toMatchObject({ ...bot, scopeId: 'channel', serviceUrl })
  expect(await db.select({ id: chatIntegrationAccess.id, status: chatIntegrationAccess.status }).from(chatIntegrationAccess).all())
    .toEqual([{ id: 'tg-gate', status: 'denied' }])
})

it('adds only shared columns on a fresh installation', async () => {
  handle = await createTestDatabase()
  expect(await handle.db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE 'teams_%'`)).toEqual([])
  for (const table of ['chat_integrations', 'chat_integration_sessions']) {
    expect(await handle.db.get(sql`SELECT name FROM pragma_table_info(${table}) WHERE name = 'provider_data'`)).toEqual({ name: 'provider_data' })
  }
})
