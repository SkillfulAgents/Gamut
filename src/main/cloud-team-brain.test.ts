// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { agents, agentVolumes, volumeDefinitions } from '@shared/lib/db/schema'
import { storedPlatformVolumeConfigSchema } from '@shared/lib/volumes/volume-config-schema'
import { getSettings, mutateSettings } from '@shared/lib/config/settings'
import { CloudWorkspaceSettingsSchema, PlatformAuthSettingsSchema } from '@shared/lib/types/skillset-schema'
import { getMounts, resolveVolume, setMountReadOnly } from '@shared/lib/services/mount-service'
import { PlatformMountableVolume } from '@shared/lib/volumes/platform-mountable-volume'
import { openBrainPreview } from '@shared/lib/services/cloud-brain-drive'
import { _resetCloudProxyKeyForTest } from '@shared/lib/services/cloud-proxy-key'
import { claimSetup } from '../api/lib/team-brain-setup'
import { discoverCloudBrain, changeCloudBrain, readCloudBrain } from './cloud-team-brain'
import type { CloudWorkspaceStatus } from '@shared/lib/services/cloud-workspace-service'
import volumes from '../api/routes/volumes'
import { Hono } from 'hono'
import { getRequestUserId } from '@shared/lib/platform-attribution/request-context'

let handle: TestDatabase
const { discover } = vi.hoisted(() => ({ discover: vi.fn<() => Promise<CloudWorkspaceStatus>>() }))
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
vi.mock('@shared/lib/services/cloud-proxy-enabled', () => ({ isCloudProxyEnabled: () => true }))
vi.mock('@shared/lib/services/cloud-workspace-service', () => ({ getCloudWorkspace: discover }))
vi.mock('@shared/lib/agent-actor/all-agents', async (original) => ({ ...await original<typeof import('@shared/lib/agent-actor/all-agents')>(), agentsHoldingDrives: async () => [] }))
vi.mock('../api/middleware/auth', () => ({
  IsAgent: () => async (c: { set(key: string, value: string): void }, next: () => Promise<void>) => {
    c.set('agentSlug', 'writer')
    await next()
  },
}))

const baseUrl = 'http://localhost:4242/cloud/test-key'
const deploymentUrl = 'https://team.example'
const endpoint = async () => ({ baseUrl, deploymentUrl })
const account = { orgId: 'org', memberId: 'member', userId: 'user' }
const status = { available: true, found: true, deploymentUrl, orgId: account.orgId, hasValidToken: true, discoveryFailed: false, status: 'deployed' }
const share = { platformId: 'vol_00000000-0000-0000-0000-0000000000aa', name: 'Notes', sources: ['slack'], cron: '0 0 * * *', lastRunAt: null, paused: false }
const brain = { ...share, deploymentUrl, orgId: account.orgId, memberId: account.memberId }
const readers = { everyAgent: false, agents: ['writer'] }
const connect = () => changeCloudBrain({ action: 'connect', brain, readers }, endpoint)
const request = vi.fn()

beforeEach(async () => {
  handle = await createTestDatabase()
  const now = new Date().toISOString()
  await mutateSettings(settings => {
    settings.platformAuth = PlatformAuthSettingsSchema.parse({ ...account, token: 'test', tokenPreview: '', email: null, label: null, createdAt: now, updatedAt: now })
    settings.cloudWorkspace = CloudWorkspaceSettingsSchema.parse({ ...account, deploymentUrl, token: 'deployment', tokenPreview: '', updatedAt: now, expiresAt: now })
  })
  discover.mockResolvedValue(status)
  vi.stubGlobal('fetch', request.mockImplementation(async () => Response.json({ state: 'found', brain: share })))
  vi.spyOn(PlatformMountableVolume.prototype, 'health').mockImplementation(async () => {
    expect(getRequestUserId()).toBe('local')
    return { name: '', kind: 'directory', size: 0, mtimeMs: 0 }
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await handle.close()
})

describe('cloud Team Brain discovery', () => {
  it('asks the authenticated proxy for the actual drive and distinguishes missing, unsupported and old deployments', async () => {
    expect(await discoverCloudBrain(endpoint)).toEqual({ state: 'found', brain })
    expect(request).toHaveBeenCalledWith(`${baseUrl}/api/team-brain/share`, expect.anything())
    for (const state of ['no-brain', 'unsupported']) {
      request.mockResolvedValueOnce(Response.json({ state }))
      expect(await discoverCloudBrain(endpoint)).toEqual({ state })
    }
    request.mockResolvedValueOnce(new Response(null, { status: 404 }))
    expect(await discoverCloudBrain(endpoint)).toEqual({ state: 'unavailable' })
    request.mockResolvedValueOnce(Response.json({ state: 'found', brain: { ...share, platformId: '../other' } }))
    expect(await discoverCloudBrain(endpoint)).toEqual({ state: 'unreachable' })
  })

  it('does not contact a sleeping or unauthenticated workspace', async () => {
    discover.mockResolvedValueOnce({ ...status, found: false, status: 'destroyed' })
    expect(await discoverCloudBrain(endpoint)).toEqual({ state: 'not-running', status: 'asleep' })
    discover.mockResolvedValueOnce({ ...status, hasValidToken: false })
    expect(await discoverCloudBrain(endpoint)).toEqual({ state: 'unreachable' })
    expect(request).not.toHaveBeenCalled()
  })

  it('refuses a drive switch, a failed access check, or an account switch during connect', async () => {
    request.mockResolvedValueOnce(Response.json({ state: 'found', brain: { ...share, platformId: share.platformId.replace(/aa$/, 'bb') } }))
    await expect(connect()).rejects.toThrow(/changed/)
    vi.mocked(PlatformMountableVolume.prototype.health).mockRejectedValueOnce(new Error('Forbidden'))
    await expect(connect()).rejects.toThrow('Forbidden')
    vi.mocked(PlatformMountableVolume.prototype.health).mockImplementationOnce(async () => {
      await mutateSettings(settings => { settings.platformAuth!.memberId = 'another' })
      return { name: '', kind: 'directory', size: 0, mtimeMs: 0 }
    })
    await expect(connect()).rejects.toThrow(/account changed/)
    expect((await getSettings()).cloudTeamBrain).toBeUndefined()
  })
})

describe('cloud Team Brain access', () => {
  it('persists the connection but rotates the preview key on restart, and enforces read-only access on WebDAV', async () => {
    const link = (await connect())!
    expect((await getSettings()).cloudTeamBrain).toMatchObject({ ...readers, brain })
    expect((await getSettings()).cloudTeamBrain).not.toHaveProperty('previewId')
    await expect(openBrainPreview(link.id)).rejects.toThrow('Drive not found')
    expect(await openBrainPreview(link.previewId)).toBeInstanceOf(PlatformMountableVolume)
    _resetCloudProxyKeyForTest()
    await expect(openBrainPreview(link.previewId)).rejects.toThrow('Drive not found')
    const restored = await readCloudBrain()
    expect(restored?.id).toBe(link.id)
    expect(restored?.previewId).not.toBe(link.previewId)
    const [mount] = await getMounts('writer')
    expect(mount).toMatchObject({ readOnly: true, type: 'platform', config: { volumeId: brain.platformId } })
    expect(await getMounts('planner')).toEqual([])
    expect(await resolveVolume('planner', mount.id)).toBeNull()
    expect(await setMountReadOnly('writer', mount.id, false, { userId: null, admin: true })).toBe(false)
    const api = new Hono().route('/api/volumes', volumes)
    const path = `/api/volumes/${mount.id}/page.md`
    vi.spyOn(PlatformMountableVolume.prototype, 'read').mockResolvedValue({
      size: 4, stream: () => new Blob(['wiki']).stream(), close: async () => {},
    })
    expect(await (await api.request(path)).text()).toBe('wiki')
    for (const method of ['PUT', 'DELETE', 'MOVE', 'MKCOL']) expect((await api.request(path, { method })).status).toBe(403)
    await changeCloudBrain({ action: 'update', id: link.id, revision: 0, readers: { everyAgent: false, agents: [] } }, endpoint)
    expect((await api.request(path)).status).toBe(403)
    expect(await resolveVolume('writer', mount.id)).toBeNull()
    await expect(changeCloudBrain({ action: 'disconnect', id: link.id, revision: 0 }, endpoint)).rejects.toThrow(/changed/)
    await changeCloudBrain({ action: 'update', id: link.id, revision: 1, readers: { everyAgent: true, agents: [] } }, endpoint)
    expect(await getMounts('new-agent')).toHaveLength(1)
    await changeCloudBrain({ action: 'disconnect', id: link.id, revision: 2 }, endpoint)
    expect(await getMounts('new-agent')).toEqual([])
    expect(await readCloudBrain()).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('refuses an existing writable drive and suppresses aliases that race with connection', async () => {
    const { db } = handle
    const now = new Date()
    const alias = {
      id: 'alias', name: 'Wiki', type: 'platform', visibility: 'public' as const, globalAccess: 'write' as const,
      config: JSON.stringify(storedPlatformVolumeConfigSchema.parse({ volumeId: share.platformId })), createdAt: now, updatedAt: now,
    }
    await db.insert(volumeDefinitions).values(alias).run()
    await expect(connect()).rejects.toThrow(/already on this computer/)
    await db.delete(volumeDefinitions).run()
    await connect()
    await db.insert(volumeDefinitions).values(alias).run()
    await db.insert(agents).values({ slug: 'writer', name: 'Writer', createdAt: now }).run()
    await db.insert(agentVolumes).values({ id: 'own', name: 'Wiki', agentSlug: 'writer', volumeId: alias.id, createdAt: now }).run()
    expect(await getMounts('writer')).toMatchObject([{ readOnly: true, cloudBrain: true }])
    expect(await resolveVolume('writer', 'own')).toBeNull()
    expect(await getMounts('planner')).toEqual([])
    expect(await resolveVolume('planner', 'global-planner-alias')).toBeNull()
  })

  it('never replaces a local setup or lets a concurrent setup displace a connection', async () => {
    const [first, second] = await Promise.allSettled([connect(), connect()])
    expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected'])
    await expect(claimSetup()).rejects.toMatchObject({ reason: 'ready' })
    const link = (await readCloudBrain())!
    await changeCloudBrain({ action: 'disconnect', id: link.id, revision: 0 }, endpoint)
    const local = await claimSetup()
    await expect(connect()).rejects.toThrow(/changed/)
    expect((await getSettings()).teamBrain).toEqual(local.setup)
  })

  it('stops serving an old grant even if settings are restored under a different account', async () => {
    const link = (await connect())!
    await mutateSettings(settings => { settings.platformAuth!.orgId = 'new-org' })
    expect(await readCloudBrain()).toBeNull()
    expect(await getMounts('writer')).toEqual([])
    await expect(openBrainPreview(link.previewId)).rejects.toThrow('Drive not found')
  })
})
