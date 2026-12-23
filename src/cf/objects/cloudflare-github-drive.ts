/**
 * A GitHub drive on Cloudflare. It is a copy of the repository with edits waiting to be pushed, so it
 * has one owner: the drive's own object (cloudflare-drive.ts), which keeps the copy in its storage
 * (github-object-disk.ts) and runs the sync. Code anywhere else (a drive's health in Settings, an
 * agent's start, an MCP tool) reaches it through `GithubDriveStub`, one RPC call per operation.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DurableObjectNamespace, SqlStorage } from 'cloudflare:workers'
import { decodeActorError, encodeActorError, type ActorErrorData } from '@shared/lib/agent-actor/actor-error-codec'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { background } from '@shared/lib/background'
import { taskManager } from '@shared/lib/background-work'
import type { StoredVolume, VolumeAttention, VolumeCacheMode } from '@shared/lib/types/mount'
import { BaseMountableVolume, type VolumeEntry, type VolumeFile } from '@shared/lib/volumes/base-mountable-volume'
import { setGithubDisk } from '@shared/lib/volumes/github-disk'
import { GithubMountableVolume } from '@shared/lib/volumes/github-mountable-volume'
import { heldGithubSync, removeGithubSync } from '@shared/lib/volumes/github-sync'
import { existingDrive } from '@shared/lib/services/mount-service'
import { storedDrive } from '@shared/lib/services/volume-service'
import { setDriveHost, instantiateVolume } from '@shared/lib/volumes/volume-factory'
import { VolumeError, VolumePreparingError } from '@shared/lib/volumes/volume-error'
import { GithubObjectDisk } from '../lib/github-object-disk'
import { callOnCurrentCode } from '../lib/object-version'
import { PURGE_DRIVE_TASK } from '../lib/purge-drive-task'
import type { DriveDurableObject } from './cloudflare-drive'

/** The operations that cross to the drive's object, named as on the volume. */
export type DriveOp = 'list' | 'stat' | 'read' | 'write' | 'delete' | 'mkdir' | 'move' | 'health' | 'whenReady' | 'remounted'
export type DriveRow = StoredVolume & { volumeId?: string }
/** What an operation answered, with the drive's status pill at that moment. */
export type DriveOutcome = { attention: VolumeAttention | null } & ({ value: unknown } | { error: DriveErrorData })
type DriveErrorData = ActorErrorData | { preparing: string | null } | { refused: string; status: VolumeError['status']; retryAfter?: number }

const driveOf = (row: DriveRow) => row.volumeId ?? row.id
const serving = new AsyncLocalStorage<{ drive: string; disk: () => GithubObjectDisk }>()

/** The storage of a drive's object as its disk. The folder is any one name: nothing else is there. */
export const githubObjectDisk = (sql: SqlStorage) => new GithubObjectDisk(sql, '/drive')

/** Runs `work` as the drive's own object: there its volume is the real one, over the object's storage. */
export function runAsDrive<T>(drive: string, disk: () => GithubObjectDisk, work: () => T): T {
  return serving.run({ drive, disk }, work)
}

/** Installs where GitHub drives live in this isolate. */
export function installGithubDrives(objects: DurableObjectNamespace<DriveDurableObject>, version: string | undefined): void {
  setGithubDisk(id => {
    const own = serving.getStore()
    // Made wherever a volume is, used only by its sync, which runs only in the drive's object.
    if (own?.drive !== id) return NO_DISK
    return own.disk()
  })
  setDriveHost({
    reach(volume, row: DriveRow, agentSlug) {
      if (!(volume instanceof GithubMountableVolume) || serving.getStore()?.drive === driveOf(row)) return volume
      return new GithubDriveStub(volume, row, agentSlug, objects, version)
    },
    async remove(type, id) {
      if (type !== 'github') return
      // The drive's row is gone, so nothing else would ever ask again.
      await forgetGithubDrive(objects, version, id).catch(async (error: unknown) => {
        console.error(`[drive ${id}] removing the deleted drive's copy failed; a task tries again:`, error)
        await taskManager().at(Date.now() + 60_000, `${PURGE_DRIVE_TASK}:${id}`, { taskType: PURGE_DRIVE_TASK, payload: { drive: id } })
      })
    },
  })
}

export async function forgetGithubDrive(objects: DurableObjectNamespace<DriveDurableObject>, version: string | undefined, drive: string): Promise<void> {
  await callOnCurrentCode(objects, drive, version, async object => object.forgetDrive())
}

/** What a request that reaches a deleted drive is told. */
export const deletedDrive = () => new WorkspaceFileError('not-found', 'This drive was deleted.')

const NO_DISK = new Proxy({ folder: '', fs: {}, onDemand: undefined }, {
  get(target, key) {
    if (key in target) return target[key as keyof typeof target]
    throw new Error('A GitHub drive is kept only in its own object')
  },
}) as unknown as GithubObjectDisk

// The status pill as last heard, so a listing that asked for a drive's health shows its pill without another call.
const pills = new Map<string, VolumeAttention | null>()
const MAX_PILLS = 1_000

class GithubDriveStub extends BaseMountableVolume<unknown> {
  readonly type = 'github'
  readonly cacheMode: VolumeCacheMode

  constructor(
    private readonly volume: GithubMountableVolume, private readonly row: DriveRow, private readonly agentSlug: string | undefined,
    private readonly objects: DurableObjectNamespace<DriveDurableObject>, private readonly version: string | undefined,
  ) {
    super(volume.id, volume.name, volume.config)
    this.cacheMode = volume.cacheMode
  }

  override get attention(): VolumeAttention | null { return pills.get(driveOf(this.row)) ?? null }
  override get sourceLabel(): string { return this.volume.sourceLabel }
  override get agentNote(): string { return this.volume.agentNote }

  private async call<T>(op: DriveOp, ...args: unknown[]): Promise<T> {
    const drive = driveOf(this.row)
    const outcome = await callOnCurrentCode(this.objects, drive, this.version, (object, callerVersion) => object.driveCall(this.row, this.agentSlug, op, args, callerVersion))
    if (pills.size >= MAX_PILLS) pills.clear()
    pills.set(drive, outcome.attention)
    if ('error' in outcome) throw decodeDriveError(outcome.error)
    return outcome.value as T
  }

  list(path: string): Promise<VolumeEntry[]> { return this.call('list', path) }
  stat(path: string): Promise<VolumeEntry> { return this.call('stat', path) }
  override health(): Promise<VolumeEntry> { return this.call('health') }
  override whenReady(): Promise<void> { return this.call('whenReady') }
  override remounted(): void { background(this.call('remounted'), { name: 'github-drive.remounted' }) }
  write(path: string, body: ReadableStream<Uint8Array>): Promise<void> { return this.call('write', path, asByteStream(body)) }
  delete(path: string): Promise<void> { return this.call('delete', path) }
  mkdir(path: string): Promise<void> { return this.call('mkdir', path) }
  move(from: string, to: string): Promise<void> { return this.call('move', from, to) }

  async read(path: string): Promise<VolumeFile> {
    const { size, body } = await this.call<{ size: number; body: ReadableStream<Uint8Array> }>('read', path)
    return {
      size,
      stream: range => range ? rangeOf(body, range.start, range.end ?? size - 1) : body,
      close: () => body.cancel(),
    }
  }
}

/** One operation, in the drive's object. */
export async function runDriveOp(row: DriveRow, agentSlug: string | undefined, op: DriveOp, args: unknown[]): Promise<DriveOutcome> {
  let volume: BaseMountableVolume<unknown> | null = null
  try {
    volume = instantiateVolume(row, agentSlug)
    if (!(volume instanceof GithubMountableVolume)) throw new VolumeError('Drive configuration is unavailable', 400)
    if (op === 'read') {
      const file = await volume.read(args[0] as string)
      return { value: { size: file.size, body: await file.stream() }, attention: volume.attention }
    }
    const value = await (volume[op] as (...args: unknown[]) => unknown).apply(volume, args)
    return { value, attention: volume.attention }
  } catch (error) {
    return { error: encodeDriveError(error), attention: volume?.attention ?? null }
  }
}

/** What the drive's sync has running, and whether edits wait for a push, when this instance uses the drive. */
export function githubDriveWork(drive: string): { working: Promise<void> | null; awaitsPush: boolean } {
  const sync = heldGithubSync(drive)
  return { working: sync?.working ?? null, awaitsPush: sync?.awaitsPush ?? false }
}

/** Pushes the edits that wait, in the drive's object. */
export async function pushGithubDrive(drive: string): Promise<'deleted' | void> {
  if (!await existingDrive(drive)) return 'deleted'
  const row = await storedDrive(drive)
  const volume = row && instantiateVolume(row)
  if (!(volume instanceof GithubMountableVolume)) return
  await volume.sync.loaded
  if (volume.sync.awaitsPush) await volume.sync.run(true)
}

/** Ends the sync of a deleted drive, in the drive's object. */
export const removeGithubDrive = removeGithubSync

function encodeDriveError(error: unknown): DriveErrorData {
  if (error instanceof VolumePreparingError) return { preparing: error.reason ?? null }
  if (error instanceof VolumeError) return { refused: error.message, status: error.status, ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }) }
  return encodeActorError(error)
}

function decodeDriveError(error: DriveErrorData): Error {
  if ('preparing' in error) return new VolumePreparingError(error.preparing ?? undefined)
  if ('refused' in error) return new VolumeError(error.refused, error.status, error.retryAfter)
  return decodeActorError(error)
}

/** RPC carries only byte streams, and an upload's may be any kind. */
function asByteStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) { controller.close(); return }
        // A byte stream refuses an empty piece.
        if (value.length) { controller.enqueue(new Uint8Array(value)); return }
      }
    },
    cancel: reason => reader.cancel(reason),
  })
}

/** Bytes `start` to `end` of a whole file's stream, which ends there. */
function rangeOf(body: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let at = 0
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done || at > end) { controller.close(); await reader.cancel(); return }
        const piece = value.subarray(Math.max(0, start - at), Math.max(0, end + 1 - at))
        at += value.length
        if (piece.length) controller.enqueue(piece)
        if (at > end) { controller.close(); await reader.cancel(); return }
        if (piece.length) return
      }
    },
    cancel: reason => reader.cancel(reason),
  })
}
