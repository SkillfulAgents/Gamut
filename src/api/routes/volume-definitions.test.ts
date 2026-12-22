// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as providers from '@shared/lib/account-providers/provider-factory'
import { ComposioAccountProvider } from '@shared/lib/account-providers/composio-account-provider'
import * as driveClient from '@shared/lib/volumes/google-drive-client'
import { VolumeError } from '@shared/lib/volumes/volume-error'
import { createHash } from 'node:crypto'
import { runtimeCapabilities } from '@shared/lib/facts/capabilities'
import { declareServerCapabilities } from '@shared/lib/facts/server-facts'
import { Hono, type MiddlewareHandler } from 'hono'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { mutateSettings } from '@shared/lib/config/settings'
import { backgroundSettled } from '@shared/lib/background'
import { registerDirectoryProvider } from '@shared/lib/team-directory/registry'
import { createFakeDirectoryProvider } from '@shared/lib/team-directory/testing/fake-directory-provider'
import { saveDirectoryConnection } from '@shared/lib/team-directory/store'
import { agentAcl, agents, user, connectedAccounts, volumeDefinitions, volumeAcl } from '@shared/lib/db/schema'
import { attachMount, getMountsWithHealth, removeMount, resolveMountPath, resolveVolume, setMountReadOnly } from '@shared/lib/services/mount-service'
import { releaseVolume, updateVolumeDefinition } from '@shared/lib/services/volume-service'
import { afterMountChange, changeDrives } from '../lib/mount-change'

let handle: TestDatabase
let folder: string
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
vi.mock('@shared/lib/auth/secret', () => ({ getOrCreateAuthSecret: async () => 'test-drive-invite-secret' }))
vi.mock('@shared/lib/agent-integrations/app-link', () => ({ resolvePublicAppBaseUrl: async () => 'https://gamut.test' }))
vi.mock('../middleware/auth', () => ({
  getReadableAgentIds: vi.fn(async () => new Set(['agent'])),
  Authenticated: (): MiddlewareHandler => async (c, next) => {
    const id = c.req.header('Test-User')
    if (!id) return c.json({ error: 'Unauthorized' }, 401)
    c.set('user' as never, { id, role: id === 'admin' ? 'admin' : 'user' } as never)
    return next()
  },
}))
vi.mock('@shared/lib/services/audit-log-service', () => ({ logAuditEvent: vi.fn() }))
// One agent's drives can fail to read: the next read of `fail` throws.
const reads = vi.hoisted(() => ({ fail: null as string | null }))
vi.mock('@shared/lib/services/mount-service', async (original) => {
  const actual = await original<typeof import('@shared/lib/services/mount-service')>()
  return { ...actual, getMounts: async (slug: string) => {
    if (reads.fail === slug) { reads.fail = null; throw new Error('unreadable') }
    return actual.getMounts(slug)
  } }
})
// Agents as the container sees them: a running one syncs its drives, a stopped one is left alone.
const containers = vi.hoisted(() => ({ running: new Set<string>(), starting: new Set<string>(), synced: new Set<string>(), calls: [] as string[] }))
vi.mock('@shared/lib/agent-actor/agent-catalog', () => ({
  isAgentRegistryInitialized: () => false,
  agents: {
    require: (slug: string) => ({
      container: {
        syncDrives: async (change?: { release?: string[]; restore?: string[] }) => {
          containers.calls.push(change?.release ? `${slug} release` : change?.restore ? `${slug} restore` : slug)
          if (containers.running.has(slug)) containers.synced.add(slug)
        },
      },
    }),
  },
}))
const running = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@shared/lib/agent-actor', () => ({ agentsHoldingDrives: async (options?: { orStarting?: boolean }) => {
  running.read()
  return [...containers.running, ...(options?.orStarting ? containers.starting : [])]
} }))
const feed = vi.hoisted(() => ({ publish: vi.fn() }))
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: feed }))
import routes from './volume-definitions'
const app = new Hono().route('/volumes', routes)
function request(route = '', method = 'GET', body?: unknown, caller = 'alice') {
  return app.request(`/volumes${route}`, {
    method, headers: { 'Content-Type': 'application/json', 'Test-User': caller },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
beforeEach(async () => {
  // The desktop app outside the sandbox, which makes a local drive of a folder by its path.
  declareServerCapabilities(runtimeCapabilities({ os: 'darwin', distribution: 'direct' }))
  vi.stubEnv('AUTH_MODE', 'true')
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'volume-api-')))
  handle = await createTestDatabase()
  containers.running.clear()
  containers.starting.clear()
  containers.synced.clear()
  containers.calls.length = 0
  feed.publish.mockClear()
  running.read.mockClear()
  await handle.db.insert(user).values(['alice', 'bob', 'admin'].map(id => ({ id, name: id, email: `${id}@example.com` }))).run()
  await handle.db.insert(agents).values({ slug: 'agent', name: 'Agent', createdAt: new Date() }).run()
})
afterEach(async () => {
  declareServerCapabilities(null)
  await backgroundSettled()
  await handle.close()
  vi.unstubAllEnvs()
  fs.rmSync(folder, { recursive: true, force: true })
})
const input = () => ({ type: 'local', config: { path: folder }, name: 'Notes' })

describe('volume definition API', () => {
  it('requires authentication and binds private ownership to the authenticated user', async () => {
    expect((await app.request('/volumes')).status).toBe(401)
    const response = await request('', 'POST', input())
    expect(response.status).toBe(201)
    const { id } = await response.json()
    expect(await (await request()).json()).toMatchObject([{ id, visibility: 'private', canManage: true }])
    expect(await (await request('', 'GET', undefined, 'bob')).json()).toEqual([])
    expect((await request(`/${id}`, 'PATCH', { name: 'Stolen' }, 'bob')).status).toBe(404)
    expect((await request(`/${id}`, 'DELETE', undefined, 'admin')).status).toBe(404)
    expect((await request('', 'POST', { ...input(), userId: 'bob' })).status).toBe(400)
  })
  it('lists public definitions for everyone, with admin-only management', async () => {
    expect((await request('', 'POST', { ...input(), visibility: 'public' })).status).toBe(403)
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    expect(await (await request()).json()).toMatchObject([{ id, visibility: 'public', canManage: false }])
    expect((await request(`/${id}`, 'DELETE')).status).toBe(404)
    expect((await request(`/${id}`, 'PATCH', { name: 'Team notes' }, 'admin')).status).toBe(200)
    expect((await request(`/${id}`, 'DELETE', undefined, 'admin')).status).toBe(200)
  })
  it('lets a co-owner manage an attached public drive while reserving visibility changes for admins', async () => {
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    await attachMount('agent', id, { userId: 'admin', admin: true })
    expect((await request(`/${id}/access`, 'POST', { userId: 'alice' }, 'admin')).status).toBe(201)
    expect((await request(`/${id}`, 'PATCH', { name: 'Forecasts', visibility: 'public' }, 'alice')).status).toBe(200)
    expect((await request(`/${id}`, 'PATCH', { visibility: 'private' }, 'alice')).status).toBe(403)
    expect(await (await request('', 'GET', undefined, 'bob')).json()).toMatchObject([{ id, visibility: 'public', attachmentCount: 1 }])
    containers.running.add('agent')
    feed.publish.mockClear()
    expect((await request(`/${id}`, 'PATCH', { visibility: 'private' }, 'admin')).status).toBe(200)
    expect(feed.publish.mock.calls).toEqual([[{ type: 'volume_attention_changed', accessChanged: true }]])
    expect(containers.synced.size).toBe(0)
    expect(await (await request('', 'GET', undefined, 'bob')).json()).toEqual([])
    expect(await (await request('', 'GET', undefined, 'alice')).json()).toMatchObject([{ id, visibility: 'private', canManage: true, attachmentCount: 1 }])
  })
  it('keeps the designated Team Brain drive public through setup and after launch', async () => {
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    const drive = { agentSlug: 'agent', volumeId: id }
    await attachMount('agent', id, { userId: 'admin', admin: true })
    for (const designation of [
      { ...drive, status: 'setting-up' as const, setupId: 'setup', step: 'location' as const, location: 'local' as const,
        schedule: 'daily' as const, everyAgent: false, agents: {} }, drive,
    ]) {
      await mutateSettings(settings => { settings.teamBrain = designation }, handle.db)
      const response = await request(`/${id}`, 'PATCH', { visibility: 'private' }, 'admin')
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'Team Brain requires a public drive' })
      expect(await (await request()).json()).toMatchObject([{ id, teamBrainDrive: true, visibility: 'public' }])
    }
    await mutateSettings(settings => { delete settings.teamBrain }, handle.db)
    expect((await request(`/${id}`, 'PATCH', { visibility: 'private' }, 'admin')).status).toBe(200)
    // A setup that checked visibility earlier cannot claim the now-private drive.
    await expect(mutateSettings(settings => { settings.teamBrain = drive }, handle.db)).rejects.toThrow()
  })

  it('notifies a directory person exactly once after granting drive ownership', async () => {
    const fake = createFakeDirectoryProvider('fake', 'Demo Directory')
    const unregister = registerDirectoryProvider(fake.provider)
    try {
      fake.setPeople('acme', [fake.person('acme', 'dana', 'Dana', 'dana@acme.test')])
      const { id: directoryId } = await saveDirectoryConnection({ provider: 'fake', tenant: { tenantId: 'acme', tenantName: 'Acme' }, credentials: { token: 'test-token' }, createdByUserId: null })
      const { id } = await (await request('', 'POST', input())).json()
      const body = { directoryRef: { directoryId, remoteId: 'dana' } }
      expect((await request(`/${id}/access`, 'POST', body, 'bob')).status).toBe(404)
      const grant = await request(`/${id}/access`, 'POST', body)
      expect(grant.status).toBe(201)
      const { userId } = await grant.json()
      expect((await request(`/${id}/access`, 'POST', { userId })).status).toBe(409)
      await backgroundSettled()
      expect(fake.sent).toMatchObject([{ user: { remoteId: 'dana' }, message: {
        headline: 'alice shared the drive Notes with you on Gamut.', link: { url: 'https://gamut.test/?join=dana%40acme.test' },
      } }])
    } finally { unregister() }
  })

  it('rejects deletion while attached and validates malformed requests', async () => {
    const { id } = await (await request('', 'POST', input())).json()
    await attachMount('agent', id, { userId: 'alice', admin: false })
    expect((await request(`/${id}`, 'DELETE')).status).toBe(409)
    expect((await request(`/${id}`, 'PATCH', { name: '../escape' })).status).toBe(400)
    expect((await request('', 'POST', { type: 'local', config: { path: 'relative' } })).status).toBe(400)
    expect((await app.request('/volumes', { method: 'POST', headers: { 'Test-User': 'alice' }, body: '{broken' })).status).toBe(400)
  })
  it('defaults to a public definition in non-authenticated deployments', async () => {
    vi.stubEnv('AUTH_MODE', 'false')
    expect((await request('', 'POST', input())).status).toBe(201)
    expect(await (await request()).json()).toMatchObject([{ visibility: 'public', canManage: true }])
  })
  it('chooses a local drive’s folder again in place, for its manager only', async () => {
    const { logAuditEvent } = await import('@shared/lib/services/audit-log-service')
    const { id } = await (await request('', 'POST', input())).json()
    await attachMount('agent', id, { userId: 'alice', admin: false })
    const response = await request(`/${id}/reconnect`, 'POST', { path: folder })
    expect(response.status).toBe(200)
    expect(logAuditEvent).toHaveBeenLastCalledWith({ userId: 'alice', object: 'volume', objectId: id, action: 'updated' })
    expect(await (await request()).json()).toMatchObject([{ id, attachmentCount: 1, health: 'ok' }])
    expect((await request(`/${id}/reconnect`, 'POST', { path: folder }, 'bob')).status).toBe(404)
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'volume-api-other-')))
    try {
      const refused = await request(`/${id}/reconnect`, 'POST', { path: other })
      expect(refused.status).toBe(400)
      expect(await refused.json()).toEqual({ error: `Choose this drive’s own folder, ${folder}. Add another folder as a new drive.` })
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
    expect((await request(`/${id}/reconnect`, 'POST', { path: folder, name: 'x' })).status).toBe(400)
    expect((await request(`/${id}/reconnect`, 'POST', { path: 7 })).status).toBe(400)
  })
  it('syncs the running agents that have the drive once its folder is chosen again, and only then', async () => {
    await handle.db.insert(agents).values(['stopped', 'other'].map(slug => ({ slug, name: slug, createdAt: new Date() }))).run()
    const { id } = await (await request('', 'POST', input())).json()
    await attachMount('agent', id, { userId: 'alice', admin: false })
    await attachMount('stopped', id, { userId: 'alice', admin: false })
    containers.running = new Set(['agent', 'other'])

    // A refused pick changes nothing, so no agent is synced.
    expect((await request(`/${id}/reconnect`, 'POST', { path: folder }, 'bob')).status).toBe(404)
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'volume-api-other-')))
    try {
      expect((await request(`/${id}/reconnect`, 'POST', { path: other })).status).toBe(400)
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
    expect(containers.calls).toEqual([])

    expect((await request(`/${id}/reconnect`, 'POST', { path: folder })).status).toBe(200)
    expect(containers.calls).toEqual(['agent'])
    expect([...containers.synced]).toEqual(['agent'])
  })
  it('syncs every running agent for a global drive, attached or not', async () => {
    await handle.db.insert(agents).values(['other', 'stopped'].map(slug => ({ slug, name: slug, createdAt: new Date() }))).run()
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    expect((await request(`/${id}`, 'PATCH', { global: 'read' }, 'admin')).status).toBe(200)
    containers.calls.length = 0
    containers.running = new Set(['agent', 'other'])
    expect((await request(`/${id}/reconnect`, 'POST', { path: folder }, 'admin')).status).toBe(200)
    expect(containers.calls.sort()).toEqual(['agent', 'other'])
    expect([...containers.synced].sort()).toEqual(['agent', 'other'])
  })
  it('syncs only the running agents whose drives a change alters, and tells every client', async () => {
    await handle.db.insert(agents).values({ slug: 'other', name: 'other', createdAt: new Date() }).run()
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    await attachMount('agent', id, { userId: 'admin', admin: true })
    containers.running = new Set(['agent', 'other'])

    // A refused change reads no agent's drives.
    expect((await request(`/${id}`, 'PATCH', { name: 'Stolen' }, 'bob')).status).toBe(404)
    expect((await request(`/${id}`, 'DELETE', undefined, 'bob')).status).toBe(404)
    expect(running.read).not.toHaveBeenCalled()
    expect((await request(`/${id}`, 'PATCH', { name: 'Notes', visibility: 'public' }, 'admin')).status).toBe(200)
    expect(containers.calls).toEqual([])
    expect((await request(`/${id}`, 'PATCH', { name: 'Team notes' }, 'admin')).status).toBe(200)
    expect([...containers.synced]).toEqual(['agent'])
    expect(feed.publish.mock.calls).toEqual([
      [{ type: 'volume_attention_changed' }],
      [{ type: 'volume_attention_changed', accessChanged: true }],
      [{ type: 'volume_attention_changed' }],
    ])

    // Its own attachment gives `agent` the same mount whether or not the drive is global.
    containers.synced.clear()
    expect((await request(`/${id}`, 'PATCH', { global: 'read' }, 'admin')).status).toBe(200)
    expect([...containers.synced]).toEqual(['other'])
    containers.synced.clear()
    expect((await request(`/${id}`, 'PATCH', { name: 'Shared notes' }, 'admin')).status).toBe(200)
    expect([...containers.synced].sort()).toEqual(['agent', 'other'])
    containers.synced.clear()
    expect((await request(`/${id}`, 'PATCH', { global: null }, 'admin')).status).toBe(200)
    expect([...containers.synced]).toEqual(['other'])
  })
  it('syncs every running agent when a global drive is deleted', async () => {
    await handle.db.insert(agents).values({ slug: 'stopped', name: 'stopped', createdAt: new Date() }).run()
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    expect((await request(`/${id}`, 'PATCH', { global: 'read' }, 'admin')).status).toBe(200)
    containers.running = new Set(['agent'])
    expect((await request(`/${id}`, 'DELETE', undefined, 'admin')).status).toBe(200)
    expect([...containers.synced]).toEqual(['agent'])
    // The agent lets the drive go before the definition is gone, so its last writes still upload.
    expect(containers.calls).toEqual(['agent release', 'agent restore'])
  })
  it('lets no running agent go of a drive whose delete is refused', async () => {
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    await attachMount('agent', id, { userId: 'admin', admin: true })
    containers.running = new Set(['agent'])
    expect((await request(`/${id}`, 'DELETE', undefined, 'admin')).status).toBe(409)
    expect(containers.calls).toEqual([])
  })
})


describe('volume browsing', () => {
  it('browses a stopped local source, with folders first and exact file names', async () => {
    fs.mkdirSync(path.join(folder, 'Reports'))
    fs.writeFileSync(path.join(folder, 'Reports', 'Q1 # 日本語.txt'), 'Volume preview')
    fs.writeFileSync(path.join(folder, 'a.txt'), 'root')
    const { id } = await (await request('', 'POST', input())).json()
    expect(await (await request(`/${id}/folders`)).json()).toEqual({ root: '', path: '', truncated: false, entries: [
      { name: 'Reports', path: 'Reports', type: 'directory', mtimeMs: expect.any(Number) },
      { name: 'a.txt', path: 'a.txt', type: 'file', mtimeMs: fs.statSync(path.join(folder, 'a.txt')).mtimeMs },
    ] })
    const filePath = encodeURIComponent('Reports/Q1 # 日本語.txt')
    const listing = await request(`/${id}/folders?path=Reports`)
    expect(await listing.json()).toMatchObject({ entries: [{ name: 'Q1 # 日本語.txt', path: 'Reports/Q1 # 日本語.txt' }] })
    const file = await request(`/${id}/file?path=${filePath}&inline=true`)
    expect(file.status).toBe(200)
    expect(await file.text()).toBe('Volume preview')
    expect(file.headers.get('content-type')).toContain('text/plain')
    expect(file.headers.get('cache-control')).toContain('no-store')
    expect(file.headers.get('content-security-policy')).toContain('sandbox')
  })
  it('authorizes each browse, download and attachment request against the definition', async () => {
    fs.writeFileSync(path.join(folder, 'private.txt'), 'Private')
    const { id } = await (await request('', 'POST', input())).json()
    await attachMount('agent', id, { userId: 'alice', admin: false })
    for (const suffix of ['/folders', '/file?path=private.txt', '/agents']) {
      expect((await request(`/${id}${suffix}`, 'GET', undefined, 'bob')).status).toBe(404)
      expect((await request(`/${id}${suffix}`, 'GET', undefined, 'admin')).status).toBe(404)
      expect((await app.request(`/volumes/${id}${suffix}`)).status).toBe(401)
    }
    expect(await (await request(`/${id}/agents`)).json()).toMatchObject({ attachments: [{ agentSlug: 'agent' }] })
  })
  it('grants and revokes direct ownership while the agent keeps using its mount', async () => {
    fs.writeFileSync(path.join(folder, 'report'), 'Quarterly forecast')
    const { id } = await (await request('', 'POST', input())).json()
    const alice = { userId: 'alice', admin: false }
    const bob = { userId: 'bob', admin: false }
    const mount = await attachMount('agent', id, alice)
    for (const stranger of ['bob', 'admin']) {
      expect((await request(`/${id}/access/search-users`, 'GET', undefined, stranger)).status).toBe(404)
      expect((await request(`/${id}/access`, 'POST', { userId: stranger }, stranger)).status).toBe(404)
    }
    expect((await request(`/${id}/access`, 'POST', { userId: 'bob', role: 'viewer' })).status).toBe(400)
    expect((await request(`/${id}/access`, 'POST', { userId: 'bob', role: 'owner' })).status).toBe(201)
    expect((await request(`/${id}/access`, 'POST', { userId: 'bob' })).status).toBe(409)
    expect(await (await request('', 'GET', undefined, 'bob')).json()).toMatchObject([{ id, canManage: true, owners: [
      { userId: 'alice', role: 'owner' }, { userId: 'bob', role: 'owner' },
    ] }])
    expect((await request(`/${id}`, 'PATCH', { name: 'Forecasts' }, 'bob')).status).toBe(200)
    expect(await resolveMountPath('agent', '/mounts/Notes/report', bob)).not.toBeNull()
    expect(await setMountReadOnly('agent', mount.id, true, bob)).toBe(true)

    expect((await request(`/${id}/access/bob`, 'DELETE')).status).toBe(200)
    expect(await (await request('', 'GET', undefined, 'bob')).json()).toEqual([])
    expect(await getMountsWithHealth('agent', bob)).toEqual([{ id: mount.id, volumeName: 'Forecasts', restricted: true }])
    expect(await resolveMountPath('agent', '/mounts/Notes/report', bob)).toBeNull()
    expect(await removeMount('agent', mount.id, bob, 'user')).toBe(false)
    expect(await removeMount('agent', mount.id, { userId: 'admin', admin: true }, 'owner')).toBe(false)
    expect(await setMountReadOnly('agent', mount.id, false, bob)).toBe(false)
    await expect(attachMount('agent', id, bob)).rejects.toMatchObject({ status: 404 })
    const runtime = await resolveVolume('agent', mount.id)
    expect(runtime).toMatchObject({ readOnly: true })
    const file = await runtime!.ops.read('report')
    expect(await new Response(await file.stream()).text()).toBe('Quarterly forecast')
    expect((await request(`/${id}/access/alice`, 'DELETE')).status).toBe(409)
    await handle.db.insert(agentAcl).values({ id: 'agent-owner', userId: 'bob', agentSlug: 'agent', role: 'owner', createdAt: new Date() }).run()
    expect(await removeMount('agent', mount.id, bob, 'owner')).toBe(true)
    expect(await (await request('', 'GET', undefined, 'bob')).json()).toEqual([])
  })

  it('keeps an owner under concurrent removals', async () => {
    const { id } = await (await request('', 'POST', input())).json()
    await request(`/${id}/access`, 'POST', { userId: 'bob' })
    const responses = await Promise.all(['alice', 'bob'].map(person => request(`/${id}/access/${person}`, 'DELETE', undefined, person)))
    expect(responses.map(r => r.status).sort()).toEqual([200, 409])
  })

  it('serves public sources to other users and hides agents they cannot read', async () => {
    fs.writeFileSync(path.join(folder, 'shared.txt'), 'Shared')
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    await handle.db.insert(agents).values({ slug: 'hidden', name: 'Hidden', createdAt: new Date() }).run()
    await attachMount('agent', id, { userId: 'alice', admin: false })
    await attachMount('hidden', id, { userId: 'alice', admin: false })
    expect((await request(`/${id}/folders`, 'GET', undefined, 'bob')).status).toBe(200)
    expect(await (await request(`/${id}/file?path=shared.txt`, 'GET', undefined, 'bob')).text()).toBe('Shared')
    const result = await (await request(`/${id}/agents`, 'GET', undefined, 'bob')).json()
    expect(result.attachments.map((item: { agentSlug: string }) => item.agentSlug)).toEqual(['agent'])
  })
  it('rejects traversal and symlink escapes without reading another source', async () => {
    const { id } = await (await request('', 'POST', input())).json()
    for (const badPath of ['../outside', '/etc/passwd', 'Reports/../../outside', 'Reports/../a', 'a\\b', 'a\0b']) {
      for (const route of ['folders', 'file']) {
        expect((await request(`/${id}/${route}?path=${encodeURIComponent(badPath)}`)).status).toBe(400)
      }
    }
    fs.symlinkSync(os.tmpdir(), path.join(folder, 'escape'))
    expect((await request(`/${id}/folders?path=escape`)).status).toBe(404)
    expect((await request(`/${id}/file?path=escape/anything.txt`)).status).toBe(400)
    expect((await request(`/${id}/file`)).status).toBe(400)
  })
  it('serves ranges and HEAD for previews, and offers original downloads', async () => {
    fs.writeFileSync(path.join(folder, 'clip.mp4'), '0123456789')
    const { id } = await (await request('', 'POST', input())).json()
    const ranged = await app.request(`/volumes/${id}/file?path=clip.mp4&inline=true`, { headers: { 'Test-User': 'alice', Range: 'bytes=2-5' } })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(await ranged.text()).toBe('2345')
    const head = await request(`/${id}/file?path=clip.mp4`, 'HEAD')
    expect(head.headers.get('content-length')).toBe('10')
    expect(await head.text()).toBe('')
    const invalid = await app.request(`/volumes/${id}/file?path=clip.mp4`, { headers: { 'Test-User': 'alice', Range: 'bytes=100-200' } })
    expect(invalid.status).toBe(416)
    const download = await request(`/${id}/file?path=clip.mp4`)
    expect(download.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(await download.text()).toBe('0123456789')
  })
})

describe('changeDrives', () => {
  it('compares a start that reads its drives during the change, and marks it only if they changed', async () => {
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    await attachMount('agent', id, { userId: 'admin', admin: true })
    const readsDuringChange = async (name: string) => {
      containers.starting = new Set(['agent'])
      await changeDrives(async () => {
        await updateVolumeDefinition(id, { name }, { userId: 'admin', admin: true })
        containers.starting.clear()
        containers.running.add('agent')
      })
      containers.running.clear()
    }
    await readsDuringChange('Notes')
    expect(containers.synced.size).toBe(0)
    await readsDuringChange('Renamed')
    expect([...containers.synced]).toEqual(['agent'])
  })
  it('syncs a start that begins during the change, since its drive read is unknown', async () => {
    await changeDrives(async () => { containers.running.add('agent') })
    expect([...containers.synced]).toEqual(['agent'])
  })
  it('syncs nothing when the change is refused', async () => {
    containers.running = new Set(['agent'])
    await expect(changeDrives(() => Promise.reject(new Error('conflict')))).rejects.toThrow('conflict')
    expect(containers.calls).toEqual([])
    expect(feed.publish).not.toHaveBeenCalled()
  })
  it('leaves out only the agent whose drives cannot be read, before or after the change', async () => {
    await handle.db.insert(agents).values({ slug: 'other', name: 'other', createdAt: new Date() }).run()
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    expect((await request(`/${id}`, 'PATCH', { global: 'read' }, 'admin')).status).toBe(200)
    containers.running = new Set(['agent', 'other'])
    for (const [failBefore, name] of [[true, 'Renamed'], [false, 'Renamed again']] as const) {
      containers.synced.clear()
      if (failBefore) reads.fail = 'agent'
      await changeDrives(async () => {
        await updateVolumeDefinition(id, { name }, { userId: 'admin', admin: true })
        if (!failBefore) reads.fail = 'agent'
      })
      expect([...containers.synced]).toEqual(['other'])
    }
  })
  it('tells every window about an agent\'s own drive change, running or not', async () => {
    await afterMountChange('agent')
    expect(feed.publish.mock.calls).toEqual([[{ type: 'volume_attention_changed' }]])
    expect(containers.synced.size).toBe(0)
  })
})

describe('turning Team Brain off', () => {
  it('syncs the running agents that lose the drive, never the Team Brain agent that keeps it', async () => {
    await handle.db.insert(agents).values(['brain', 'reader', 'other'].map(slug => ({ slug, name: slug, createdAt: new Date() }))).run()
    const { id } = await (await request('', 'POST', { ...input(), visibility: 'public' }, 'admin')).json()
    await attachMount('brain', id, { userId: 'admin', admin: true })
    await attachMount('reader', id, { userId: 'admin', admin: true })
    expect((await request(`/${id}`, 'PATCH', { global: 'read' }, 'admin')).status).toBe(200)
    containers.running = new Set(['brain', 'reader', 'other'])

    await changeDrives(() => releaseVolume(id, 'brain'))
    expect([...containers.synced].sort()).toEqual(['other', 'reader'])
  })
})

describe('manual Google Drive sync', () => {
  const provider = new ComposioAccountProvider()
  beforeEach(async () => {
    vi.spyOn(providers, 'getAccountProviderByName').mockReturnValue(provider)
    vi.spyOn(driveClient, 'driveRequest').mockImplementation(async (_, req) => {
      expect(req.path).toBe('drive/v3/about')
      return Response.json({ user: { permissionId: 'owner' } })
    })
    vi.spyOn(provider, 'getConnection').mockResolvedValue({ id: 'connection', status: 'ACTIVE', oauthScopes: ['https://www.googleapis.com/auth/drive'] })
    const now = new Date()
    await handle.db.insert(connectedAccounts).values({ id: 'google', providerConnectionId: 'connection', toolkitSlug: 'googledrive', userId: 'alice', displayName: 'Demo', createdAt: now, updatedAt: now })
    await handle.db.insert(volumeDefinitions).values({ id: 'project', type: 'googledrive', visibility: 'private', createdBy: 'alice', name: 'Project',
      config: JSON.stringify({ accountId: 'google', folderId: 'folder', folderName: 'Project', driveName: 'My Drive' }), createdAt: now, updatedAt: now })
    await handle.db.insert(volumeAcl).values({ id: 'bob', volumeId: 'project', userId: 'bob', role: 'owner', createdAt: now })
  })

  it('requires both the private drive and the underlying account to belong to the caller', async () => {
    expect((await request('/project/sync')).status).toBe(200)
    for (const caller of ['bob', 'admin']) expect((await request('/project/sync', 'GET', undefined, caller)).status).toBe(404)
    await handle.db.update(volumeDefinitions).set({ visibility: 'public' })
    expect((await request('/project/sync')).status).toBe(404)
  })

  const name = 'Brief.txt'
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  const original = { id: 'original', version: '1', size: 6, hash: hash('before') }
  const content = Buffer.from('after')
  const metadata = {
    id: original.id, name, version: original.version, sha256Checksum: original.hash, mimeType: 'text/plain',
    size: 6, modifiedTime: '2026-12-21T00:00:00Z', capabilities: { canDownload: true },
  }
  async function post() {
    const { key } = await (await request('/project/sync')).json()
    return (body: object) => {
      if (!('content' in body) || !Buffer.isBuffer(body.content)) return request('/project/sync', 'POST', { key, ...body })
      const { content: bytes, ...meta } = body
      return app.request('/volumes/project/sync', {
        method: 'POST', body: new Uint8Array(bytes), headers: { 'Test-User': 'alice', 'Content-Type': 'application/octet-stream',
          'X-Gamut-Sync': JSON.stringify({ key, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex'), ...meta }) },
      })
    }
  }
  function fakeDrive() {
    const state = { files: [metadata], incompleteSearch: false, writeStatus: 200, bytes: 'before' }
    const call = vi.mocked(driveClient.driveRequest).mockClear().mockImplementation(async (account, req) => {
      expect(account).toBe('google')
      if (req.path === 'drive/v3/about') return Response.json({ user: { permissionId: 'owner' } })
      if (req.path === 'drive/v3/files/folder') return Response.json({ mimeType: 'application/vnd.google-apps.folder', trashed: false })
      if (req.path === 'drive/v3/files') {
        expect(req.query?.q?.startsWith("'folder' in parents and trashed = false")).toBe(true)
        return Response.json({ files: state.files, incompleteSearch: state.incompleteSearch })
      }
      if (req.path === 'drive/v3/files/original' && req.query?.alt === 'media') return new Response(state.bytes)
      if (req.path === 'drive/v2/files/original') return Response.json({ version: '1', etag: '"old"', parents: [{ id: 'folder' }] })
      if (req.path === 'upload/drive/v2/files/original' && req.method === 'PUT') {
        expect(req.headers?.['If-Match']).toBe('"old"')
        const text = new TextDecoder().decode(req.bytes)
        if (state.writeStatus === 412) throw new VolumeError('Changed', 409)
        if (state.writeStatus === 403) throw new VolumeError('Read-only', 403)
        state.files = [{ ...metadata, version: '2', size: text.length, sha256Checksum: hash(text) }]
        return Response.json({ id: original.id })
      }
      throw new Error('Unexpected request')
    })
    return { state, call }
  }
  afterEach(() => vi.restoreAllMocks())
  it('keeps the pairing on reconnect only for the same Google identity, and rejects old previews', async () => {
    const call = vi.spyOn(driveClient, 'driveRequest')
    const identity = (permissionId: string) => call.mockImplementation(async () => Response.json({ user: { permissionId } }))
    identity('alice')
    const first = await (await request('/project/sync')).json()
    await handle.db.update(connectedAccounts).set({ providerConnectionId: 'refreshed' })
    const second = await (await request('/project/sync')).json()
    expect(second.pairKey).toBeTruthy()
    expect(second.pairKey).toBe(first.pairKey)
    expect(second.key).not.toBe(first.key)
    expect((await request('/project/sync', 'POST', { key: first.key, action: 'scan' })).status).toBe(409)
    identity('different')
    expect((await (await request('/project/sync')).json()).pairKey).not.toBe(first.pairKey)
  })

  it('escapes exact Drive names and shares a recent root check across downloads', async () => {
    const send = await post()
    const { state, call } = fakeDrive()
    const name = "Fyze's résumé (1).txt"
    state.files = [{ ...metadata, name }]
    for (let i = 0; i < 3; i++) {
      const result = await send({ action: 'download', name, expected: original })
      expect(result.status).toBe(200)
      expect(await result.text()).toBe('before')
    }
    const requests = call.mock.calls.map(([, req]) => req)
    expect(requests.filter(req => req.path === 'drive/v3/files/folder').length).toBeLessThanOrEqual(1)
    const lookups = requests.filter(req => req.path === 'drive/v3/files')
    expect(lookups).toHaveLength(3)
    for (const req of lookups) expect(req.query?.q).toContain("name = 'Fyze\\'s résumé (1).txt'")
  })

  it('distinguishes invalid sync requests from unexpected upstream responses', async () => {
    const send = await post()
    const { call } = fakeDrive()
    expect((await send({ action: 'other' })).status).toBe(400)
    call.mockResolvedValueOnce(Response.json({ unexpected: true }))
    expect((await send({ action: 'scan' })).status).toBe(503)
  })

  it('paginates raw listings and visits supported child folders without following shortcuts', async () => {
    const send = await post()
    const { call } = fakeDrive()
    call.mockImplementation(async (_, req) => {
      if (req.path === 'drive/v3/files/folder') return Response.json({ mimeType: 'application/vnd.google-apps.folder', trashed: false })
      if (req.query?.q?.startsWith("'child'")) return Response.json({ files: [{ ...metadata, name: 'notes.pdf' }] })
      if (req.query?.pageToken === 'more') return Response.json({ files: [{ ...metadata, id: 'child', name: 'Project', mimeType: 'application/vnd.google-apps.folder' }] })
      return Response.json({ nextPageToken: 'more', files: Array.from({ length: 51 }, (_, i) => ({ ...metadata, id: String(i), name: i + '.txt' })) })
    })
    const result = await send({ action: 'scan' })
    expect(result.status).toBe(200)
    const entries = await result.json()
    expect(entries).toHaveLength(52)
    expect(entries).toContainEqual({ name: 'Project/notes.pdf', file: { ...original, ancestors: ['child'] } })
  })

  it('checks a nested path in one query per validation, refusing moved or duplicate ancestors', async () => {
    const send = await post()
    const { call } = fakeDrive()
    const fallback = call.getMockImplementation()!
    const chain = ['a', 'b', 'c'].map((id, i) => ({
      ...metadata, name: id, id, parents: [['folder', 'a', 'b'][i]], mimeType: 'application/vnd.google-apps.folder',
    }))
    call.mockImplementation(async (account, req, options) => {
      if (req.query?.q?.includes("'a' in parents")) return Response.json({ files: chain })
      if (req.query?.q?.includes("'c' in parents")) {
        return fallback(account, { ...req, query: { q: "'folder' in parents and trashed = false" } }, options)
      }
      if (req.path === 'drive/v2/files/original') return Response.json({ version: '1', etag: '"old"', parents: [{ id: 'c' }] })
      return fallback(account, req, options)
    })
    const input = { name: 'a/b/c/' + name, expected: { ...original, ancestors: ['a', 'b', 'c'] } }
    expect((await send({ ...input, action: 'download' })).status).toBe(200)
    expect((await send({ ...input, action: 'upload', content })).status).toBe(200)
    expect(call.mock.calls.filter(([, req]) => req.query?.q?.includes("'a' in parents"))).toHaveLength(3)
    expect(call.mock.calls.length).toBeLessThanOrEqual(10)
    chain[1].parents = ['other']
    expect((await send({ ...input, action: 'download' })).status).toBe(409)
    chain[1].parents = ['a']
    chain.push({ ...chain[1], id: 'duplicate' })
    expect((await send({ ...input, action: 'download' })).status).toBe(409)
  })

  it('scans 20 siblings in two batches and fails closed on missing parent metadata', async () => {
    const send = await post()
    const { call } = fakeDrive()
    const folders = Array.from({ length: 20 }, (_, i) => ({ ...metadata, id: 'd' + i, name: 'dir' + i, mimeType: 'application/vnd.google-apps.folder' }))
    let omitParent = false
    call.mockImplementation(async (_, req) => {
      if (req.path.endsWith('/folder')) return Response.json({ mimeType: folders[0].mimeType, trashed: false })
      const q = req.query?.q ?? ''
      if (q.includes("'folder' in parents")) return Response.json({ files: folders })
      return Response.json({ files: folders.filter(dir => q.includes("'" + dir.id + "' in parents"))
        .map(dir => ({ ...metadata, id: 'f' + dir.id, parents: omitParent ? undefined : [dir.id] })) })
    })
    const rows = await (await send({ action: 'scan' })).json()
    expect(rows).toHaveLength(20)
    expect(rows[19]).toMatchObject({ name: 'dir19/Brief.txt', file: { id: 'fd19' } })
    expect(call).toHaveBeenCalledTimes(4)
    omitParent = true
    expect((await send({ action: 'scan' })).status).toBe(409)
  })

  it.each([
    ['application/json', '{ "price": 7 }', '{"price":7}'],
    ['text/csv', '\uFEFFamount,usd', 'amount,usd'],
  ])('recovers only verified original bytes after proxy conversion of %s', async (mimeType, exact, altered) => {
    const send = await post()
    const { call } = fakeDrive()
    const expected = { ...original, hash: hash(exact), size: Buffer.byteLength(exact) }
    let corrupt = false
    call.mockImplementation(async (_, req) => {
      if (req.path.endsWith('/folder')) return Response.json({ mimeType: 'application/vnd.google-apps.folder', trashed: false })
      if (!req.headers?.Range) return Response.json({ files: [{ ...metadata, mimeType, sha256Checksum: expected.hash, size: expected.size }] })
      const [start, end] = req.headers.Range.slice(6).split('-').map(Number)
      const bytes = start === 0 && end === expected.size - 1 ? altered : exact.slice(start, end + 1)
      return new Response(corrupt ? 'x' : bytes, { status: 206, headers: { 'Content-Type': mimeType } })
    })
    const request = { action: 'download', name, expected }
    expect(Buffer.from(await (await send(request)).arrayBuffer())).toEqual(Buffer.from(exact))
    corrupt = true
    expect((await send(request)).status).toBe(409)
  })

  it('rejects repeated page tokens without using a partial listing', async () => {
    const send = await post()
    const { call } = fakeDrive()
    call.mockImplementation(async (_, req) => Response.json(req.path === 'drive/v3/files/folder'
      ? { mimeType: 'application/vnd.google-apps.folder', trashed: false }
      : { nextPageToken: 'again', files: [] }))
    expect((await send({ action: 'scan' })).status).toBe(400)
    expect(call.mock.calls.length).toBeLessThan(5)
  })
  it('refuses to publish bytes differing from the reviewed digest or length', async () => {
    const send = await post()
    const { call } = fakeDrive()
    const update = { name, action: 'upload', expected: original, content }
    expect((await send({ ...update, hash: hash('unreviewed') })).status).toBe(409)
    expect((await send({ ...update, size: 4 })).status).toBe(409)
    expect((await send({ ...update, size: 25 * 1024 ** 2 + 1 })).status).toBe(400)
    expect(call.mock.calls.every(([, req]) => req.method === 'GET')).toBe(true)
  })

  it.each([false, true])('guards every resumable chunk and never retries a stale commit (stale=%s)', async stale => {
    const send = await post()
    const { call, state } = fakeDrive()
    const handle = call.getMockImplementation()!
    const session = 'https://www.googleapis.com/upload/drive/v2/files/original?upload_id=test'
    const bytes = Buffer.alloc(5 * 1024 * 1024, 255)
    const chunks: Buffer[] = []
    call.mockImplementation(async (account, req, options) => {
      if (req.method !== 'PUT') return handle(account, req, options)
      expect(req.headers?.['If-Match']).toBe('"old"')
      if (req.query?.uploadType === 'resumable') return new Response(null, { headers: { Location: session } })
      expect(req.path).toBe(session)
      chunks.push(Buffer.from(req.bytes!))
      if (chunks.length === 1) {
        expect(req.headers?.['Content-Range']).toBe('bytes 0-4194303/*')
        return new Response(null, { status: 308, headers: { Range: 'bytes=0-4194303' } })
      }
      expect(req.headers?.['Content-Range']).toBe('bytes 4194304-5242879/5242880')
      if (stale) throw new VolumeError('Stale', 409)
      state.files = [{ ...metadata, version: '2', size: bytes.length, sha256Checksum: createHash('sha256').update(bytes).digest('hex') }]
      return Response.json({ id: original.id })
    })
    const result = await send({ action: 'upload', name, expected: original, content: bytes })
    expect(result.status).toBe(stale ? 409 : 200)
    expect(chunks).toHaveLength(2)
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true)
    expect(state.files[0].version).toBe(stale ? '1' : '2')
  })

  it('identifies oversized Drive files while keeping the exact limit eligible', async () => {
    const send = await post()
    const { state } = fakeDrive()
    const size = 25 * 1024 ** 2
    state.files = [{ ...metadata, size }, { ...metadata, id: 'big', name: 'Big.zip', size: size + 1 }]
    const scan = await send({ action: 'scan' })
    expect(await scan.json()).toEqual([
      expect.objectContaining({ file: expect.objectContaining({ size }) }),
      { name: 'Big.zip', oversizedBytes: size + 1 },
    ])
  })

  it('reports the file count limit only after 1,000 Drive entries', async () => {
    const send = await post()
    const { state } = fakeDrive()
    state.files = Array.from({ length: 1000 }, (_, i) => ({ ...metadata, id: String(i), name: i + '.txt' }))
    expect(await (await send({ action: 'scan' })).json()).toHaveLength(1000)
    state.files.push(metadata)
    expect(await (await send({ action: 'scan' })).json()).toMatchObject({ error: expect.stringContaining('1,000 files') })
  })

  it('rejects more than a GiB of eligible Drive files before transfer', async () => {
    const send = await post()
    const { state } = fakeDrive()
    state.files = Array.from({ length: 41 }, (_, i) => ({ ...metadata, id: String(i), name: i + '.zip', size: 25 * 1024 ** 2 }))
    const over = await send({ action: 'scan' })
    expect(over.status).toBe(400)
    expect(await over.json()).toMatchObject({ error: expect.stringContaining('1 GiB') })
    state.files[40].size = 24 * 1024 ** 2
    expect(await (await send({ action: 'scan' })).json()).toHaveLength(41)
    expect(await (await send({ action: 'scan', exclusions: ['0.zip'] })).json()).toHaveLength(40)
  })

  it('requires explicit approval for a zero-byte replacement before issuing a write', async () => {
    const send = await post()
    const { call } = fakeDrive()
    const empty = { action: 'upload', name, expected: original, content: Buffer.alloc(0) }
    expect((await send(empty)).status).toBe(409)
    expect(call.mock.calls.some(([, req]) => req.method === 'PUT')).toBe(false)
    expect((await send({ ...empty, confirmEmpty: true })).status).toBe(200)
    expect(call.mock.calls.filter(([, req]) => req.method === 'PUT')).toHaveLength(1)
  })

  it('serializes two devices updating the same preview and rejects the stale one', async () => {
    const send = await post()
    const { call } = fakeDrive()
    const edit = { action: 'upload', name, expected: original, content }
    const results = await Promise.all([send(edit), send(edit)])
    expect(results.map(r => r.status).sort()).toEqual([200, 409])
    expect(call.mock.calls.filter(([, req]) => req.method === 'PUT')).toHaveLength(1)
  })

  it('refuses to checkpoint or retry a create when an external writer creates a namesake', async () => {
    const send = await post()
    const { state } = fakeDrive()
    state.files = []
    const create = vi.spyOn(driveClient, 'driveUpload').mockImplementation(async () => {
      const made = { ...metadata, id: 'new', size: 5, sha256Checksum: hash('after') }
      state.files = [metadata, made]
      return made
    })
    const edit = { action: 'upload', name, content }
    expect((await send(edit)).status).toBe(409)
    expect((await send(edit)).status).toBe(409)
    expect(create).toHaveBeenCalledTimes(1)
    expect(state.files[0]).toEqual(metadata)
  })

  it('reads and conditionally updates the original by ID, then verifies the new bytes', async () => {
    const send = await post()
    const { state } = fakeDrive()
    expect(await (await send({ action: 'scan' })).json()).toEqual([{ name, file: original }])
    expect(await (await send({ action: 'download', name, expected: original })).text()).toBe('before')
    state.bytes = 'wrong'
    const corrupt = await send({ action: 'download', name, expected: original })
    expect(corrupt.status).toBe(409)
    expect(await corrupt.json()).toMatchObject({ error: expect.stringContaining('bytes') })
    const upload = { action: 'upload', name, expected: original, content }
    expect(await (await send(upload)).json()).toEqual({ ...original, version: '2', size: 5, hash: hash('after') })
    expect((await send(upload)).status).toBe(409)
  })

  it('creates a new file only inside the selected root and checks the returned identity', async () => {
    const send = await post()
    const { state } = fakeDrive()
    state.files = []
    const create = vi.spyOn(driveClient, 'driveUpload').mockImplementation(async (accountId, session, stream) => {
      expect(accountId).toBe('google')
      expect(session.json).toEqual({ name, parents: ['folder'] })
      expect(await new Response(stream).text()).toBe('after')
      const made = { ...metadata, id: 'new', size: 5, sha256Checksum: hash('after') }
      state.files = [made]
      return made
    })
    const upload = { action: 'upload', name, content }
    expect(await (await send(upload)).json()).toEqual({ id: 'new', size: 5, hash: hash('after'), version: '1' })
    expect((await send(upload)).status).toBe(409)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('rejects incomplete, ambiguous, unauthorized or mismatched targets before sending bytes', async () => {
    const send = await post()
    const { state, call } = fakeDrive()
    const upload = { action: 'upload', name, expected: original, content }
    expect((await send({ ...upload, key: 'other' })).status).toBe(409)
    expect((await send({ ...upload, name: '../escape.txt' })).status).toBe(400)
    expect(call).not.toHaveBeenCalled()
    expect((await send({ ...upload, expected: { ...original, id: 'elsewhere' } })).status).toBe(409)
    expect((await send({ ...upload, expected: undefined })).status).toBe(409)
    state.files.push({ ...metadata, name: 'brief.txt' })
    expect((await send(upload)).status).toBe(409)
    state.files = [{ ...metadata, mimeType: 'application/vnd.google-apps.shortcut' }]
    expect((await send(upload)).status).toBe(409)
    state.incompleteSearch = true
    expect((await send(upload)).status).toBe(400)
    expect(call.mock.calls.every(([, req]) => req.method === 'GET')).toBe(true)
  })

  it.each(['drive.readonly', 'drive.file', ''])('denies uploads without a full Drive grant (%s)', async scope => {
    const send = await post()
    const { call } = fakeDrive()
    vi.mocked(provider.getConnection).mockResolvedValue({ id: 'connection', status: 'ACTIVE', oauthScopes: scope ? ['https://www.googleapis.com/auth/' + scope] : undefined })
    expect((await (await request('/project/sync')).json()).canUpload).toBe(false)
    expect((await send({ action: 'download', name, expected: original })).status).toBe(200)
    expect((await send({ action: 'upload', name, expected: original, content })).status).toBe(403)
    expect(call.mock.calls.every(([, req]) => req.method === 'GET')).toBe(true)
  })

  it.each([[403, 403], [412, 409]])('does not retry a rejected conditional write (%i)', async (failure, status) => {
    const send = await post()
    const { state, call } = fakeDrive()
    state.writeStatus = failure
    expect((await send({ action: 'upload', name, expected: original, content })).status).toBe(status)
    expect(call.mock.calls.filter(([, req]) => req.method !== 'GET')).toHaveLength(1)
  })
})
