// @libsql-must-pass
import { afterEach, expect, it, vi } from 'vitest'
import { migrationBundle } from '../db/migrations/bundle'
import { migrateFromBundle } from '../db/open-database'
import { scheduledTasks } from '../db/schema'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { sessionWaits, type SessionWaiter } from '../session-waits'

let handle: TestDatabase
vi.mock('../db', () => ({ get db() { return handle.db } }))
afterEach(async () => { await handle?.close() })

it('moves a pending wake with its id, original creation time and delivery fields', async () => {
  const index = migrationBundle.findIndex(m => m.sql.some(statement => statement.includes('INSERT INTO session_waits')))
  expect(index).toBeGreaterThan(0)
  handle = await createTestDatabase({ migrations: migrationBundle.slice(0, index) })
  const createdAt = new Date('2026-06-15T12:00:00.123Z')
  const nextExecutionAt = new Date('2026-06-16T09:00:00.456Z')
  await handle.db.insert(scheduledTasks).values([{
    id: 'old-wake', agentSlug: 'test-agent', resumeSessionId: 's1', createdAt, nextExecutionAt,
    scheduleType: 'at', scheduleExpression: 'at tomorrow 9am', prompt: 'check', name: 'Checking',
    timezone: 'UTC', createdByUserId: 'creator', status: 'pending',
  }, {
    id: 'bare-wake', agentSlug: 'test-agent', resumeSessionId: 's2', createdAt, nextExecutionAt,
    scheduleType: 'at', scheduleExpression: 'at tomorrow 9am', prompt: 'look', status: 'pending',
  }, {
    id: 'standalone', agentSlug: 'test-agent', createdAt, nextExecutionAt,
    scheduleType: 'at', scheduleExpression: 'at tomorrow 9am', prompt: 'report', status: 'pending',
  }, {
    id: 'woken', agentSlug: 'test-agent', resumeSessionId: 's3', createdAt, nextExecutionAt,
    scheduleType: 'at', scheduleExpression: 'at tomorrow 9am', prompt: 'done', status: 'executed',
  }])
  await migrateFromBundle(handle.db)
  const waiter: SessionWaiter = { type: 'session', agentSlug: 'test-agent', sessionId: 's1' }
  expect(await sessionWaits.heldBy(waiter)).toEqual([{
    id: 'old-wake', createdAt, waiter, on: { kind: 'wake' }, wakeAt: nextExecutionAt.getTime(),
    scheduleExpression: 'at tomorrow 9am', note: 'check', summary: 'Checking', timezone: 'UTC', createdByUserId: 'creator',
  }])
  expect(await sessionWaits.heldBy({ ...waiter, sessionId: 's2' })).toMatchObject([{ id: 'bare-wake', note: 'look', wakeAt: nextExecutionAt.getTime() }])
  expect(await sessionWaits.waitingOn('wake', 'wake')).toHaveLength(2)
  expect((await handle.db.select().from(scheduledTasks)).map(task => task.id).sort()).toEqual(['standalone', 'woken'])
})
