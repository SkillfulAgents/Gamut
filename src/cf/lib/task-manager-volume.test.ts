import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { backgroundSettled } from '@shared/lib/background'
import type { StoredVolume, VolumeAttention } from '@shared/lib/types/mount'
import { BaseMountableVolume, type VolumeEntry, type VolumeFile } from '@shared/lib/volumes/base-mountable-volume'
import { VolumeError, VolumePreparingError } from '@shared/lib/volumes/volume-error'
import type { VolumeServing } from '@shared/lib/volumes/volume-factory'

const object = vi.hoisted(() => ({
  serving: null as object | null,
  call: vi.fn(),
  remove: vi.fn(async () => {}),
  instantiate: vi.fn(),
}))
vi.mock('../objects/cloudflare-task-manager', () => ({
  servingTaskManager: () => object.serving,
  callVolumeInTaskManager: (...args: unknown[]) => object.call(...args),
  removeVolumeInTaskManager: (...args: unknown[]) => (object.remove as (...args: unknown[]) => Promise<void>)(...args),
}))
vi.mock('@shared/lib/volumes/volume-factory', () => ({ instantiateVolume: (...args: unknown[]) => object.instantiate(...args) }))

import { answerVolumeCall, servedInTaskManager, type VolumeCall } from './task-manager-volume'

/** The drive as the task manager object makes it: files in memory, and a record of what it was asked. */
class Drive extends BaseMountableVolume<{ repo: string }> {
  readonly type = 'github'
  readonly cacheMode = 'local'
  override readonly ignoreSize = true
  readonly files = new Map<string, string>([['notes.txt', 'hello world']])
  readonly asked: string[] = []
  failure: Error | null = null
  note: VolumeAttention | null = null

  override get sourceLabel(): string { return `GitHub · ${this.config.repo}` }
  override get attention(): VolumeAttention | null { return this.note }
  private ask(what: string): void {
    this.asked.push(what)
    if (this.failure) throw this.failure
  }

  async list(path: string): Promise<VolumeEntry[]> { this.ask(`list ${path}`); return [...this.files].map(([name, text]) => ({ name, kind: 'file', size: text.length, mtimeMs: 1 })) }
  async stat(path: string): Promise<VolumeEntry> { this.ask(`stat ${path}`); return { name: path, kind: path ? 'file' : 'directory', size: this.files.get(path)?.length ?? 0, mtimeMs: 1 } }
  override async health(): Promise<VolumeEntry> { this.ask('health'); return { name: '', kind: 'directory', size: 0, mtimeMs: 1 } }
  override async whenReady(): Promise<void> { this.ask('whenReady') }
  override remounted(): void { this.ask('remounted') }
  async read(path: string): Promise<VolumeFile> {
    this.ask(`read ${path}`)
    const text = this.files.get(path)
    if (text === undefined) throw new WorkspaceFileError('not-found')
    return { size: text.length, stream: (range) => new Blob([range ? text.slice(range.start, range.end + 1) : text]).stream(), close: async () => {} }
  }
  async write(path: string, body: ReadableStream<Uint8Array>): Promise<void> { this.ask(`write ${path}`); this.files.set(path, await new Response(body).text()) }
  async delete(path: string): Promise<void> { this.ask(`delete ${path}`); this.files.delete(path) }
  async mkdir(path: string): Promise<void> { this.ask(`mkdir ${path}`) }
  async move(from: string, to: string): Promise<void> { this.ask(`move ${from} ${to}`) }
}

const env = { TASK_MANAGER: {}, VERSION: undefined } as never
const row: StoredVolume = { id: 'mount-1', name: 'Project', type: 'github', config: { repo: 'team/project' } }
let drive: Drive
let here: { instantiate: ReturnType<typeof vi.fn<VolumeServing['instantiate']>>; remove: ReturnType<typeof vi.fn<NonNullable<VolumeServing['remove']>>> }

function mounted() {
  return servedInTaskManager(env, 'github')(here).instantiate(row, 'writer')!
}

beforeEach(() => {
  vi.clearAllMocks()
  object.serving = null
  drive = new Drive(row.id, row.name, { repo: 'team/project' })
  here = { instantiate: vi.fn<VolumeServing['instantiate']>(() => drive), remove: vi.fn<NonNullable<VolumeServing['remove']>>(async () => {}) }
  object.instantiate.mockImplementation(() => drive)
  // The object's side of a call: it runs the call while it is the one serving.
  object.call.mockImplementation(async (_env: unknown, stored: StoredVolume, agentSlug: string | undefined, call: VolumeCall) => {
    object.serving = {}
    try {
      return await answerVolumeCall(stored, agentSlug, call)
    } finally {
      object.serving = null
    }
  })
})

describe('a drive the task manager object serves', () => {
  it('is the usual volume inside the object, and elsewhere a shim that describes the same drive', () => {
    object.serving = {}
    expect(mounted()).toBe(drive)

    object.serving = null
    const shim = mounted()
    expect(shim).not.toBe(drive)
    expect(here.instantiate).toHaveBeenLastCalledWith(row, 'writer')
    expect([shim.id, shim.name, shim.type, shim.cacheMode, shim.ignoreSize, shim.readOnly, shim.mountPath, shim.sourceLabel])
      .toEqual(['mount-1', 'Project', 'github', 'local', true, false, '/mounts/Project', 'GitHub · team/project'])
    // Describing the drive asked nothing of it here.
    expect(drive.asked).toEqual([])
  })

  it('hands each call to the object, for the mount and the agent it was made for', async () => {
    const shim = mounted()

    expect((await shim.list('')).map((entry) => entry.name)).toEqual(['notes.txt'])
    expect(await shim.stat('notes.txt')).toMatchObject({ kind: 'file', size: 11 })
    await shim.write('new.txt', new Blob(['written']).stream())
    await shim.mkdir('docs')
    await shim.move('new.txt', 'docs/new.txt')
    await shim.delete('notes.txt')
    await shim.whenReady()
    shim.remounted()
    await backgroundSettled()

    expect(drive.asked).toEqual(['list ', 'stat notes.txt', 'write new.txt', 'mkdir docs', 'move new.txt docs/new.txt', 'delete notes.txt', 'whenReady', 'remounted'])
    expect(drive.files.get('new.txt')).toBe('written')
    expect(object.call).toHaveBeenCalledWith(env, row, 'writer', { op: 'list', path: '' })
    expect(object.instantiate).toHaveBeenCalledWith(row, 'writer')
  })

  it('reads a file as its size, then the bytes asked for', async () => {
    const file = await mounted().read('notes.txt')
    expect(file.size).toBe(11)
    expect(await new Response(await file.stream({ start: 6, end: 10 })).text()).toBe('world')
    await (await mounted().read('notes.txt')).close()
    expect(object.call.mock.calls.map(([, , , call]) => (call as VolumeCall).op)).toEqual(['size', 'bytes', 'size'])
  })

  it('throws what the drive threw, as the drive routes know it', async () => {
    const shim = mounted()
    await expect(shim.read('nothing')).rejects.toEqual(expect.objectContaining({ constructor: WorkspaceFileError, code: 'not-found', status: 404 }))

    drive.failure = new VolumePreparingError('GitHub copy failed')
    await expect(shim.health()).rejects.toEqual(expect.objectContaining({ constructor: VolumePreparingError, reason: 'GitHub copy failed', status: 503 }))
    drive.failure = new VolumePreparingError()
    await expect(shim.list('')).rejects.toEqual(expect.objectContaining({ constructor: VolumePreparingError, reason: undefined }))
    drive.failure = new VolumeError('GitHub is rate limiting this account.', 429, 30)
    await expect(shim.list('')).rejects.toEqual(expect.objectContaining({ constructor: VolumeError, status: 429, retryAfter: 30, message: 'GitHub is rate limiting this account.' }))
  })

  it('shows the attention line its last health check read, a failed check included', async () => {
    const shim = mounted()
    expect(shim.attention).toBeNull()

    drive.note = { unsynced: 2 }
    await shim.list('')
    expect(shim.attention).toBeNull()
    await shim.health()
    expect(mounted().attention).toEqual({ unsynced: 2 })

    drive.note = { badge: { label: 'Sync paused', tone: 'warning' }, unsynced: 2 }
    drive.failure = new VolumePreparingError()
    await expect(shim.health()).rejects.toBeInstanceOf(VolumePreparingError)
    expect(mounted().attention).toEqual({ badge: { label: 'Sync paused', tone: 'warning' }, unsynced: 2 })
  })

  it('removes what a drive stored where its sync runs', async () => {
    const serving = servedInTaskManager(env, 'github')(here)
    await serving.remove!('volume-1')
    expect(object.remove).toHaveBeenCalledWith(env, 'github', 'volume-1')
    expect(here.remove).not.toHaveBeenCalled()

    object.serving = {}
    await serving.remove!('volume-1')
    expect(here.remove).toHaveBeenCalledWith('volume-1')
    expect(object.remove).toHaveBeenCalledOnce()
  })

  it('answers a drive it cannot make as not found', async () => {
    object.instantiate.mockReturnValue(null)
    expect(await answerVolumeCall(row, 'writer', { op: 'list', path: '' })).toMatchObject({ error: { name: 'WorkspaceFileError', fields: { code: 'not-found' } } })
  })
})
