// @libsql-must-pass
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../testing/create-test-database'
import { chatIntegrations, type NewChatIntegration } from '../schema'
import { runDataMigrations } from './index'
import { resumeRetryCappedIntegrations } from './0012-resume-retry-capped-integrations'

let handle: TestDatabase
beforeEach(async () => { handle = await createTestDatabase() })
afterEach(async () => { await handle.close() })

it('retries only integrations the retry limit paused, once', async () => {
  const row = (id: string, status: 'active' | 'paused', errorMessage: string | null): NewChatIntegration =>
    ({ id, agentSlug: 'a', provider: 'slack', config: '{}', status, errorMessage, createdAt: new Date(0), updatedAt: new Date(0) })
  await handle.db.insert(chatIntegrations).values([
    row('capped', 'paused', 'Auto-paused after 15 failed reconnection attempts'),
    row('by-hand', 'paused', null),
    row('revoked', 'paused', 'Slack bot token invalid: An API error occurred: invalid_auth'),
  ]).run()

  expect(await runDataMigrations(handle.db, [resumeRetryCappedIntegrations])).toEqual([12])
  const status = Object.fromEntries((await handle.db.select().from(chatIntegrations).all()).map(r => [r.id, r.status]))
  expect(status).toEqual({ capped: 'error', 'by-hand': 'paused', revoked: 'paused' })
  expect(await runDataMigrations(handle.db, [resumeRetryCappedIntegrations])).toEqual([])
})
