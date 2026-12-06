import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { authAccount, connectedAccounts, user } from '@shared/lib/db/schema'

let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

// Composio's logins per member; the listing answers for the member the sync acts as.
const remote = vi.hoisted(() => ({ perMember: true, actingUser: null as string | null, actedAs: [] as string[], byUser: new Map<string, { id: string; status: string; toolkitSlug: string }[]>() }))

vi.mock('@shared/lib/platform-attribution', () => ({
  PLATFORM_PROVIDER_ID: 'platform',
  attribution: { requiresActingMember: async () => true },
  runWithRequestUser: async (userId: string, fn: () => unknown) => {
    remote.actingUser = userId
    remote.actedAs.push(userId)
    try { return await fn() } finally { remote.actingUser = null }
  },
}))
vi.mock('@shared/lib/account-providers', () => ({
  getRegisteredProviders: async () => [{
    name: 'composio',
    listsPerMember: async () => remote.perMember,
    listConnections: async () => remote.byUser.get(remote.actingUser ?? '') ?? [],
    getAccountDisplayName: async () => 'carol@example.com',
  }],
}))
vi.mock('@shared/lib/config/settings', () => ({ getAccountProviderUserId: async () => undefined }))
vi.mock('@shared/lib/services/connection-sync-service', () => ({ syncAgentsAssignedConnectedAccount: async () => true }))

const { accountSyncService } = await import('./account-sync-service')

let handle: TestDatabase

async function addUser(id: string, signIn?: 'platform' | 'credential') {
  await testDb.insert(user).values({ id, name: id, email: `${id}@example.com` })
  if (signIn) await testDb.insert(authAccount).values({ id: `acc-${id}`, accountId: `${signIn}-${id}`, providerId: signIn, userId: id, updatedAt: new Date() })
}

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  remote.byUser.clear()
  remote.actedAs = []
  remote.perMember = true
})

afterEach(async () => {
  accountSyncService.stop()
  await handle.close()
})

describe('account sync on a cloud workspace', () => {
  it('acts as account owners and users with a platform sign-in, and imports a member with no account here', async () => {
    await addUser('carol', 'platform')
    remote.byUser.set('carol', [{ id: 'conn-carol', status: 'ACTIVE', toolkitSlug: 'googledrive' }])
    await addUser('dave')
    await addUser('bob', 'credential')
    await addUser('erin')
    const now = new Date()
    await testDb.insert(connectedAccounts).values({
      id: 'dave-drive', providerConnectionId: 'conn-dave', providerName: 'composio', toolkitSlug: 'googledrive',
      displayName: 'dave@example.com', status: 'active', userId: 'dave', createdAt: now, updatedAt: now,
    })

    await accountSyncService.syncAll()

    expect(remote.actedAs.sort()).toEqual(['carol', 'dave'])
    const rows = await testDb.select().from(connectedAccounts).where(eq(connectedAccounts.userId, 'carol'))
    expect(rows.map((r) => r.providerConnectionId)).toEqual(['conn-carol'])
  })

  it('adds no new members for a provider that lists one shared set for everyone', async () => {
    remote.perMember = false
    await addUser('carol', 'platform')

    await accountSyncService.syncAll()

    expect(remote.actedAs).toEqual([])
  })
})
