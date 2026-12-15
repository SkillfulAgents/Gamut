// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { InvalidAppRecordError, insertRecordIfAbsent } from '@shared/lib/app-records/records'
import { localWebhookEndpointKey } from '@shared/lib/app-records/record-schemas'
import type { LocalWebhookEndpoint } from './endpoint-schema'

let handle: TestDatabase
let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

import { appRecordEndpointStore } from './endpoint-store'

const endpoint = (n: number, overrides: Partial<LocalWebhookEndpoint> = {}): LocalWebhookEndpoint => ({
  id: `whep_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  scope: 'local',
  name: `endpoint ${n}`,
  status: 'active',
  verification: { algorithm: 'hmac-sha256', encoding: 'hex', header: 'x-hub-signature-256', prefix: 'sha256=', template: '{body}', secret: 's3cret' },
  filterExp: null,
  createdAt: '2026-12-04T12:00:00.000Z',
  disabledAt: null,
  ...overrides,
})

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
})
afterEach(async () => {
  await handle.close()
})

describe('appRecordEndpointStore', () => {
  it('keeps endpoints across reads, secret included, and refuses a second one with the same id', async () => {
    const store = appRecordEndpointStore()
    expect(await store.create(endpoint(1))).toBe(true)
    expect(await store.create(endpoint(1, { name: 'other' }))).toBe(false)
    expect(await store.get(endpoint(1).id)).toEqual(endpoint(1))
    expect(await store.get(endpoint(2).id)).toBeNull()
  })

  it('updates as a compare-and-set, and counts only active endpoints', async () => {
    const store = appRecordEndpointStore()
    await store.create(endpoint(1))
    await store.create(endpoint(2))
    await store.create(endpoint(3, { status: 'disabled', disabledAt: '2026-12-04T12:00:00.000Z' }))
    expect(await store.countActive()).toBe(2)
    const updated = await store.update(endpoint(1).id, (current) => ({ ...current, status: 'disabled', disabledAt: '2026-12-04T13:00:00.000Z' }))
    expect(updated?.status).toBe('disabled')
    expect(await store.countActive()).toBe(1)
    expect(await store.update(endpoint(9).id, (current) => current)).toBeNull()
  })

  it('never writes an endpoint its schema refuses', async () => {
    const store = appRecordEndpointStore()
    await expect(store.create(endpoint(1, { verification: { algorithm: 'ed25519' } as never }))).rejects.toBeInstanceOf(InvalidAppRecordError)
    expect(await store.get(endpoint(1).id)).toBeNull()
  })

  it('counts a record it cannot read toward the limit rather than letting it free a place', async () => {
    const store = appRecordEndpointStore()
    await insertRecordIfAbsent(localWebhookEndpointKey(endpoint(5).id), '{"not":"an endpoint"}')
    expect(await store.countActive()).toBe(1)
    await expect(store.get(endpoint(5).id)).rejects.toBeInstanceOf(InvalidAppRecordError)
  })
})
