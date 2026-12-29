// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import * as schema from '@shared/lib/db/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

let handle: TestDatabase
let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => true }))
vi.mock('@shared/lib/auth/index', () => ({
  getAuth: () => ({
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const userId = headers.get('x-owner')
        const deviceId = headers.get('x-device')
        return { response: userId ? {
          user: { id: userId }, session: { id: 'session', userId, deviceId },
        } : null, headers: new Headers() }
      },
    },
  }),
}))
vi.mock('@shared/lib/meeting-integrations/participant-credential', () => ({
  authenticateMeetingParticipant: async () => null,
  meetingParticipantMayRequest: () => false,
}))
vi.mock('@shared/lib/config/settings', () => ({
  getApnsRelayConfig: async () => ({ url: 'https://relay.example', enabled: true }),
}))

import pushRouter from './push'
import { listApnsDevices, deleteApnsDeviceById } from '@shared/lib/notifications/push/apns-device-service'

const app = new Hono().route('/api/push', pushRouter)
const endpoint = '/api/push/devices'
const token = 'Android:MiXeD_Ab.cD-9932'
const registration = { platform: 'android', token, workspaceTag: 'tag-1' }
const relay = vi.fn(async () => new Response(null, { status: 204 }))

function register(body: unknown, device = 'phone', owner = 'member') {
  return app.request(endpoint, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-owner': owner, 'x-device': device },
  })
}
function forget(value: string, owner = 'member') {
  return app.request(`${endpoint}/${encodeURIComponent(value)}`, {
    method: 'DELETE', headers: { 'x-owner': owner, 'x-device': 'phone' },
  })
}

beforeEach(async () => {
  vi.stubGlobal('fetch', relay)
  relay.mockClear()
  handle = await createTestDatabase()
  testDb = handle.db
  const now = new Date()
  await testDb.insert(schema.user).values({
    id: 'member', name: 'Member', email: 'member@example.com', emailVerified: true,
    createdAt: now, updatedAt: now,
  }).run()
  await testDb.insert(schema.mobileDevice).values({
    id: 'phone', userId: 'member', refreshTokenHash: 'test-hash',
    createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 86_400_000),
  }).run()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await handle.close()
})

describe('shared mobile registration', () => {
  it('registers, refreshes and rotates without changing FCM token case, then scopes removal to the owner', async () => {
    expect(await (await register(registration)).json()).toEqual({ success: true, platform: 'android' })
    expect(relay).toHaveBeenCalledWith('https://relay.example/capabilities/android', expect.objectContaining({ redirect: 'error' }))
    expect((await register({ ...registration, workspaceTag: 'tag-2' })).status).toBe(200)
    const rows = await listApnsDevices()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ token, platform: 'android', workspaceTag: 'tag-2', mobileDeviceId: 'phone', userId: 'member' })
    // A delayed failure for an older registration cannot prune the refreshed device.
    await deleteApnsDeviceById(rows[0].id, new Date(0))
    expect(await listApnsDevices()).toHaveLength(1)

    const rotated = token + 'X'
    expect((await register({ ...registration, token: rotated })).status).toBe(200)
    expect((await listApnsDevices()).map(row => row.token)).toEqual([rotated])
    expect((await forget(rotated.toLowerCase())).status).toBe(404)
    expect((await forget(rotated, 'someone-else')).status).toBe(404)
    expect((await forget(rotated)).status).toBe(204)
    expect(await listApnsDevices()).toHaveLength(0)
  })

  it('retains the original APNs contract and case-insensitive deletion without contacting the relay', async () => {
    const hex = 'AB'.repeat(32)
    expect(await (await register({ token: hex })).json()).toEqual({ success: true })
    expect((await listApnsDevices())[0]).toMatchObject({ platform: 'ios', token: hex.toLowerCase() })
    expect((await forget(hex)).status).toBe(204)
    expect(relay).not.toHaveBeenCalled()
  })

  it('rejects malformed, unpaired and unauthenticated registrations before a relay fetch', async () => {
    for (const invalid of [{ token }, { ...registration, platform: 'ios' }, { ...registration, token: 'a'.repeat(64) },
      { ...registration, token: 'invalid/url' }, { ...registration, workspaceTag: 'https://example.com' },
      { ...registration, platform: 'other' }, { token, platform: 'android' }]) {
      expect((await register(invalid)).status).toBe(400)
    }
    expect((await register(registration, '')).status).toBe(403)
    expect((await register(registration, 'phone', '')).status).toBe(401)
    expect(relay).not.toHaveBeenCalled()
    expect(await listApnsDevices()).toHaveLength(0)
  })

  it('leaves polling active on legacy, unreachable or unconfigured relays', async () => {
    for (const status of [200, 404, 429, 503]) {
      relay.mockResolvedValueOnce(new Response(null, { status }))
      expect((await register(registration)).status).toBe(503)
    }
    relay.mockRejectedValueOnce(new Error('offline'))
    expect((await register(registration)).status).toBe(503)
    expect(await listApnsDevices()).toHaveLength(0)
  })
})
