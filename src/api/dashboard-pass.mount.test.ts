// @libsql-must-pass
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { backgroundSettled } from '@shared/lib/background'

vi.hoisted(() => { process.env.AUTH_MODE = 'true' })

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))

import app from './index'

beforeAll(async () => { handle = await createTestDatabase() })
afterAll(async () => {
  await backgroundSettled()
  await handle.close()
  delete process.env.AUTH_MODE
})

describe('a dashboard pass in the real app, auth mode', () => {
  it('answers the origin-less page\'s preflight itself, not with the app\'s CORS', async () => {
    const res = await app.request('/api/d/x/api/llm/v1/messages', {
      method: 'OPTIONS',
      headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-api-key' },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })
})
