// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MiddlewareHandler } from 'hono'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { agentConnectedAccounts, agents, agentVolumes, connectedAccounts, scheduledTasks, volumeDefinitions } from '@shared/lib/db/schema'
import { mutateSettings } from '@shared/lib/config/settings'
import { BRAIN_UPKEEP_NAME } from '@shared/lib/config/team-brain-schema'
import { volumeConfigSchema } from '@shared/lib/volumes/volume-config-schema'
import routes from './team-brain'

let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
const { readable } = vi.hoisted(() => ({ readable: vi.fn() }))
vi.mock('../middleware/auth', () => ({
  Authenticated: (): MiddlewareHandler => async (c, next) => c.req.header('authorization') ? next() : c.json({}, 401),
  IsAdmin: (): MiddlewareHandler => async c => c.json({}, 403),
  getReadableAgentIds: readable,
}))

const platformId = 'vol_00000000-0000-0000-0000-0000000000aa'
const now = new Date()
const member = { headers: { authorization: 'Bearer member' } }
const share = () => routes.request('/share', member)
async function seed(type: 'platform' | 'local' = 'platform') {
  const { db } = handle
  await db.insert(agents).values({ slug: 'brain', name: 'Team Brain', createdAt: now }).run()
  const config = volumeConfigSchema.parse({ type, config: type === 'platform' ? { volumeId: platformId } : { path: '/private/notes' } }).config
  await db.insert(volumeDefinitions).values({
    id: 'drive', name: 'Company wiki', type, visibility: 'public', config: JSON.stringify(config), createdAt: now, updatedAt: now,
  }).run()
  await db.insert(agentVolumes).values({ id: 'attachment', name: 'wiki', agentSlug: 'brain', volumeId: 'drive', createdAt: now }).run()
  await mutateSettings(settings => { settings.teamBrain = { agentSlug: 'brain', volumeId: 'drive' } })
}
beforeEach(async () => {
  handle = await createTestDatabase()
  readable.mockResolvedValue(new Set(['brain']))
})
afterEach(async () => { await handle.close() })

describe('GET /api/team-brain/share', () => {
  it('requires authentication, allows members to discover, and keeps setup admin-only', async () => {
    expect((await routes.request('/share')).status).toBe(401)
    expect(await (await share()).json()).toEqual({ state: 'no-brain' })
    expect((await routes.request('/setup', member)).status).toBe(403)
  })

  it('requires access to the agent and a public drive still mounted on it', async () => {
    await seed()
    readable.mockResolvedValueOnce(new Set())
    expect((await share()).status).toBe(403)
    await handle.db.delete(agentVolumes).run()
    expect((await share()).status).toBe(403)
  })

  it('does not disclose a local folder to a desktop', async () => {
    await seed('local')
    expect(await (await share()).json()).toEqual({ state: 'unsupported' })
  })

  it('shares only the drive identity, active toolkit names and upkeep metadata', async () => {
    await seed()
    const { db } = handle
    await db.insert(scheduledTasks).values({
      id: 'task', name: BRAIN_UPKEEP_NAME, agentSlug: 'brain', status: 'paused', scheduleType: 'cron',
      scheduleExpression: '0 3 * * *', prompt: 'private instructions', createdAt: now, lastExecutedAt: now, nextExecutionAt: now,
    }).run()
    for (const [id, toolkitSlug, status] of [['a', 'slack', 'active'], ['b', 'slack', 'active'], ['c', 'gmail', 'revoked']] as const) {
      await db.insert(connectedAccounts).values({
        id, toolkitSlug, status, providerConnectionId: id, displayName: 'Private account', createdAt: now, updatedAt: now,
      }).run()
      await db.insert(agentConnectedAccounts).values({ id, agentSlug: 'brain', connectedAccountId: id, createdAt: now }).run()
    }
    expect(await (await share()).json()).toEqual({
      state: 'found', brain: { platformId, name: 'Company wiki', sources: ['slack'], paused: true, cron: '0 3 * * *', lastRunAt: now.toISOString() },
    })
  })
})
