import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurableObjectNamespace, DurableObjectState } from 'cloudflare:workers'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { backgroundSettled } from '@shared/lib/background'
import type { StoredVolume } from '@shared/lib/types/mount'
import { setGithubDisk } from '@shared/lib/volumes/github-disk'
import { blobSha } from '@shared/lib/volumes/github-sync-state'
import { GithubMountableVolume } from '@shared/lib/volumes/github-mountable-volume'
import { VolumeError, VolumePreparingError } from '@shared/lib/volumes/volume-error'
import { instantiateVolume, removeVolume, setDriveHost } from '@shared/lib/volumes/volume-factory'
import { memorySql } from '../testing/memory-sql'
import type { Env } from '../index'

const client = vi.hoisted(() => ({ githubHead: vi.fn(), githubTree: vi.fn(), githubTarball: vi.fn(), githubBlob: vi.fn(), githubBlobStream: vi.fn(), githubCommit: vi.fn() }))
vi.mock('@shared/lib/volumes/github-client', () => client)
vi.mock('@shared/lib/services/agent-service', () => ({ getAgentRecord: async () => ({ name: 'Writer' }) }))
vi.mock('@shared/lib/volumes/guarded-upload', () => ({ guardedUpload: (_a: unknown, _k: unknown, _b: unknown, _s: unknown, run: () => unknown) => run(), guardDelete: async () => {} }))
const drives = vi.hoisted(() => new Map<string, unknown>())
vi.mock('@shared/lib/services/mount-service', () => ({ existingDrive: async (id: string) => drives.has(id) ? id : null }))
const tasks = vi.hoisted(() => ({ at: vi.fn() }))
vi.mock('@shared/lib/background-work', async original => ({ ...await original<object>(), taskManager: () => tasks }))
vi.mock('@shared/lib/services/volume-service', () => ({ storedDrive: async (id: string) => drives.get(id) ?? null }))
vi.mock('../boot', async () => ({ boot: async () => {}, serveInObject: async () => new Response(), ...(await import('./cloudflare-github-drive')) }))

import { DriveDurableObject } from './cloudflare-drive'
import { installGithubDrives } from './cloudflare-github-drive'

const row: StoredVolume = { id: 'drive-1', name: 'Project', type: 'github', config: { accountId: 'a', repoId: 1, owner: 'team', repo: 'project', branch: 'main', path: '' } }
const mount = (agent: string) => ({ ...row, id: `mount-${agent}`, volumeId: 'drive-1' })
let remote: Record<string, Buffer>, head: string, history: Buffer[]
const push = (files: Record<string, string>) => {
  history.push(...Object.values(remote))
  for (const [name, text] of Object.entries(files)) remote[name] = Buffer.from(text)
  head = `${Number(head) + 1}`.padStart(40, '0')
}

/** The namespace: one live instance per name over storage that outlives it, called with copies as RPC does. */
function namespace() {
  const stores = new Map<string, { sql: ReturnType<typeof memorySql>; kv: Map<string, unknown>; alarm: number | null }>()
  const live = new Map<string, DriveDurableObject>()
  const reached: string[] = []
  const world = { down: false }
  const instance = (name: string, named = true): DriveDurableObject => {
    const store = stores.get(name) ?? { sql: memorySql(), kv: new Map<string, unknown>(), alarm: null }
    stores.set(name, store)
    const storage = {
      get sql() { return store.sql }, kv: { get: (key: string) => store.kv.get(key), put: (key: string, value: unknown) => store.kv.set(key, value) },
      setAlarm: async (at: number) => { store.alarm = at }, deleteAlarm: async () => { store.alarm = null },
      deleteAll: async () => { store.sql = memorySql(); store.kv.clear() },
    }
    return new DriveDurableObject({ id: { name: named ? name : undefined, toString: () => name }, storage, waitUntil: () => {}, abort: () => {} } as unknown as DurableObjectState, { VERSION: { id: 'v', timestamp: '2026-12-01T00:00:00.000Z' } } as Env)
  }
  const copy = (value: unknown): unknown => value instanceof ReadableStream ? value : Array.isArray(value) ? value.map(copy)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)])) : structuredClone(value)
  const objects = { getByName: (name: string) => new Proxy({}, { get: (_t, key) => async (...args: unknown[]) => {
    if (world.down) throw new Error('the object is unreachable')
    reached.push(`${name} ${String(key)}`)
    if (!live.has(name)) live.set(name, instance(name))
    return copy(await (Reflect.get(live.get(name)!, key) as (...a: unknown[]) => unknown).apply(live.get(name), copy(args) as unknown[]))
  } }) } as unknown as DurableObjectNamespace<DriveDurableObject>
  return Object.assign(world, {
    objects, reached, stores, live,
    /** The isolate ends: the next call meets a new instance. */
    evict: (name: string) => live.delete(name),
    /** The alarm of an object that is not running: its instance has no name. */
    wake: (name: string) => { const object = instance(name, false); live.set(name, object); return object.alarm() },
  })
}

let world: ReturnType<typeof namespace>
const volume = (agent: string) => instantiateVolume(mount(agent), agent)!
const text = async (agent: string, name: string) => new Response(await (await volume(agent).read(name)).stream()).text()
const write = (agent: string, name: string, body: string) => volume(agent).write(name, new Blob([body]).stream())
/** A check is due again once the last one is 30 s old. */
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  remote = { 'notes.txt': Buffer.from('one\ntwo\nthree\nfour\nfive\n'), 'src/a.ts': Buffer.from('a') }
  head = '1'.padStart(40, '0'); history = []
  client.githubHead.mockImplementation(async () => head)
  client.githubTree.mockImplementation(async () => Object.entries(remote).map(([path, bytes]) => ({ path, sha: blobSha(bytes), mode: '100644', type: 'blob', size: bytes.length })))
  client.githubBlob.mockImplementation(async (_c: unknown, sha: string) => [...Object.values(remote), ...history].find(bytes => blobSha(bytes) === sha))
  client.githubCommit.mockImplementation(async (_c: unknown, expected: string, changes: { path: string; contents: Buffer | null }[]) => {
    if (expected !== head) throw new WorkspaceFileError('not-accessible', 'moved')
    for (const change of changes) { if (change.contents) remote[change.path] = change.contents; else delete remote[change.path] }
    return head = `${Number(head) + 1}`.padStart(40, '0')
  })
  drives.set('drive-1', row)
  world = namespace()
  installGithubDrives(world.objects, undefined)
  await volume('a').whenReady()
})
afterEach(async () => { vi.useRealTimers(); await backgroundSettled(); setDriveHost(null); setGithubDisk(null); drives.clear(); vi.clearAllMocks() })

describe('a GitHub drive on Cloudflare', () => {
  it("is one copy in the drive's object, whoever asks and from wherever", async () => {
    expect(volume('a')).not.toBeInstanceOf(GithubMountableVolume)
    expect((await volume('a').list('')).map(entry => entry.name)).toEqual(['notes.txt', 'src'])
    await volume('a').mkdir('new')
    await write('a', 'new/file', 'hello')
    expect(await text('b', 'new/file')).toBe('hello')
    await volume('b').move('new/file', 'src/b.ts')
    await volume('b').delete('new')
    expect((await volume('a').list('src')).map(entry => entry.name)).toEqual(['a.ts', 'b.ts'])
    expect(client.githubTree).toHaveBeenCalledTimes(1)
    expect(new Set(world.reached.map(call => call.split(' ')[0]))).toEqual(new Set(['drive-1']))
  })

  it('reads a range, and answers failures as their own classes', async () => {
    const file = await volume('a').read('notes.txt')
    expect(file.size).toBe(24)
    expect(await new Response(await file.stream({ start: 4, end: 8 })).text()).toBe('two\nt')
    await (await volume('a').read('notes.txt')).close()
    await expect(volume('a').read('nothing')).rejects.toEqual(expect.objectContaining({ constructor: WorkspaceFileError, code: 'not-found' }))
    client.githubHead.mockRejectedValue(new VolumeError('GitHub is busy. Please try again shortly.', 429, 5))
    const other = { ...row, id: 'drive-2' }
    await expect(instantiateVolume(other)!.health()).rejects.toBeInstanceOf(VolumePreparingError)
  })

  it('merges a write against what its mount read before the object restarted', async () => {
    const read = await text('a', 'notes.txt')
    world.evict('drive-1')
    push({ 'notes.txt': read.replace('one', 'ONE from a teammate') })
    later(31_000)
    expect((await volume('b').stat('notes.txt')).size).toBe(24)
    await volume('b').list('')
    await write('a', 'notes.txt', read.replace('five', 'FIVE from the agent'))
    expect(await text('b', 'notes.txt')).toBe('ONE from a teammate\ntwo\nthree\nfour\nFIVE from the agent\n')
  })

  it('starts a remounted mount afresh, also when the object restarted before it heard', async () => {
    const read = await text('a', 'notes.txt')
    world.evict('drive-1')
    volume('a').remounted()
    await backgroundSettled()
    push({ 'notes.txt': read.replace('one', 'ONE') })
    later(31_000)
    await volume('a').list('')
    await write('a', 'notes.txt', 'written without reading\n')
    expect(await text('b', 'notes.txt')).toBe('written without reading\n')
  })

  it('pushes from its alarm what a restarted object had not pushed', async () => {
    await write('a', 'src/a.ts', 'changed')
    expect(world.stores.get('drive-1')!.alarm).toBeGreaterThan(Date.now() + 120_000)
    vi.clearAllTimers()
    world.evict('drive-1')
    expect(String(remote['src/a.ts'])).toBe('a')
    await world.wake('drive-1')
    expect(String(remote['src/a.ts'])).toBe('changed')
    expect(client.githubCommit).toHaveBeenCalledOnce()
  })

  it("shows a conflict's pill to code outside the object once it asked for the drive's health", async () => {
    const read = await text('a', 'notes.txt')
    push({ 'notes.txt': read.replace('two', 'theirs') })
    later(31_000)
    await volume('b').list('')
    await write('a', 'notes.txt', read.replace('two', 'ours'))
    const drive = instantiateVolume(row)!
    await drive.health()
    expect(instantiateVolume(row)!.attention).toMatchObject({ badge: { label: '1 conflict' }, unsynced: 1 })
  })

  it('does not copy a deleted drive again for a call that read it before', async () => {
    const late = volume('a')
    drives.delete('drive-1')
    await removeVolume('github', 'drive-1')
    await expect(late.whenReady()).rejects.toEqual(expect.objectContaining({ constructor: WorkspaceFileError, code: 'not-found' }))
    world.evict('drive-1')
    await expect(late.health()).rejects.toMatchObject({ code: 'not-found' })
    expect(client.githubTree).toHaveBeenCalledTimes(1)
  })

  it('leaves the removal to a task when the object cannot be reached, or to its own alarm', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await write('a', 'src/a.ts', 'changed')
    drives.delete('drive-1')
    world.down = true
    await removeVolume('github', 'drive-1')
    expect(tasks.at).toHaveBeenCalledExactlyOnceWith(expect.any(Number), 'cloudflare.purge-drive:drive-1', { taskType: 'cloudflare.purge-drive', payload: { drive: 'drive-1' } })
    world.down = false
    const store = world.stores.get('drive-1')!
    const before = store.sql
    vi.clearAllTimers()
    world.evict('drive-1')
    await world.wake('drive-1')
    expect(before.exec('SELECT count(*) AS n FROM entry').one()).toEqual({ n: 0 })
    expect([...store.kv.keys()]).toEqual(['deleted'])
    expect(client.githubCommit).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('counts as busy while a push its own timer started runs, and while a download is read', async () => {
    const restarts = () => world.live.get('drive-1')!.checkVersion('2027-01-01T00:00:00.000Z')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let land = () => {}
    const commit = client.githubCommit.getMockImplementation()!
    client.githubCommit.mockImplementationOnce(async (...args) => { await new Promise<void>(resolve => { land = resolve }); return commit(...args) })
    await write('a', 'src/a.ts', 'changed')
    await vi.advanceTimersByTimeAsync(16_000)
    expect(restarts()).toBe(false)
    land()
    await vi.waitFor(() => expect(String(remote['src/a.ts'])).toBe('changed'))
    await vi.waitFor(() => expect(restarts()).toBe(true))
    const file = await volume('a').read('notes.txt')
    expect(restarts()).toBe(false)
    await file.close()
    await vi.waitFor(() => expect(restarts()).toBe(true))
    warn.mockRestore()
  })

  it('leaves nothing in its storage once the drive is deleted', async () => {
    await write('a', 'src/a.ts', 'changed')
    const before = world.stores.get('drive-1')!.sql
    await removeVolume('github', 'drive-1')
    expect(before.exec('SELECT count(*) AS n FROM entry').one()).toEqual({ n: 0 })
    expect(world.stores.get('drive-1')!.alarm).toBeNull()
    await vi.advanceTimersByTimeAsync(200_000)
    expect(client.githubCommit).not.toHaveBeenCalled()
  })
})
