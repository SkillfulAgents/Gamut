/**
 * A drive that one place must serve, on Cloudflare. A GitHub drive's sync (github-sync.ts) keeps its
 * lock, its push timer and what each mount read in memory. Here every isolate that touched a drive
 * made its own sync, and each one cleared the pull stage and the kept versions as it loaded. So the
 * org's task manager object serves every call to such a drive: every isolate can reach it, and its
 * memory lasts while a push timer is pending. There the drive is the volume desktop makes. In any
 * other place it is a `TaskManagerVolume`, a thin shim that hands each call to that object.
 */
import type { ByteRange } from '@shared/lib/agent-actor/types'
import { decodeActorError, encodeActorError, type ActorErrorData } from '@shared/lib/agent-actor/actor-error-codec'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { background } from '@shared/lib/background'
import type { StoredVolume, VolumeAttention, VolumeCacheMode, VolumeType } from '@shared/lib/types/mount'
import { BaseMountableVolume, type VolumeEntry, type VolumeFile } from '@shared/lib/volumes/base-mountable-volume'
import { VolumeError, VolumePreparingError } from '@shared/lib/volumes/volume-error'
import { instantiateVolume, type VolumeServing } from '@shared/lib/volumes/volume-factory'
import type { Env } from '../index'
import { callVolumeInTaskManager, removeVolumeInTaskManager, servingTaskManager } from '../objects/cloudflare-task-manager'

/** One call to a drive, as it crosses to the task manager object. A read is two: its size, then its bytes. */
export type VolumeCall =
  | { op: 'list' | 'stat' | 'size' | 'delete' | 'mkdir'; path: string }
  | { op: 'bytes'; path: string; range?: ByteRange }
  | { op: 'write'; path: string; body: ReadableStream<Uint8Array> }
  | { op: 'move'; from: string; to: string }
  | { op: 'health' | 'whenReady' | 'remounted' }

/** How a call ended. A health check also carries the drive's attention line, which is read without waiting. */
export type VolumeOutcome = ({ value: unknown } | { error: ActorErrorData }) & { attention?: VolumeAttention | null }

type TaskManagerEnv = Pick<Env, 'TASK_MANAGER' | 'VERSION'>

/** What each drive's last health check here read: `attention` is a getter, and its readers check health first. */
const attentions = new Map<string, VolumeAttention | null>()

/** For `setVolumeServing`: the task manager object makes a type's drives as usual, and every other place reaches them there. */
export function servedInTaskManager(env: TaskManagerEnv, type: VolumeType): (here: VolumeServing) => VolumeServing {
  return (here) => ({
    instantiate: (row, agentSlug) => {
      const made = here.instantiate(row, agentSlug)
      return made && !servingTaskManager() ? new TaskManagerVolume(env, row, agentSlug, made) : made
    },
    remove: async (id) => (servingTaskManager() ? here.remove?.(id) : removeVolumeInTaskManager(env, type, id)),
  })
}

/** In the task manager object: runs one call on the drive it serves. */
export async function answerVolumeCall(row: StoredVolume, agentSlug: string | undefined, call: VolumeCall): Promise<VolumeOutcome> {
  const volume = instantiateVolume(row, agentSlug)
  const attention = () => (call.op === 'health' && volume ? { attention: volume.attention } : {})
  try {
    if (!volume) throw new WorkspaceFileError('not-found')
    const value = await run(volume, call)
    return { value, ...attention() }
  } catch (error) {
    return { error: encodeActorError(error), ...attention() }
  }
}

async function run(volume: BaseMountableVolume<unknown>, call: VolumeCall): Promise<unknown> {
  switch (call.op) {
    case 'list': return volume.list(call.path)
    case 'stat': return volume.stat(call.path)
    case 'health': return volume.health()
    case 'whenReady': return volume.whenReady()
    case 'remounted': return volume.remounted()
    case 'size': {
      const file = await volume.read(call.path)
      await file.close()
      return file.size
    }
    case 'bytes': return (await volume.read(call.path)).stream(call.range)
    case 'write': return volume.write(call.path, call.body)
    case 'delete': return volume.delete(call.path)
    case 'mkdir': return volume.mkdir(call.path)
    case 'move': return volume.move(call.from, call.to)
  }
}

/** The error the drive threw, as the drive routes know it: a volume error keeps its status, a preparing one its reason. */
function thrown(data: ActorErrorData): Error {
  if (data.name !== 'VolumeError') return decodeActorError(data)
  const preparing = /^preparing(?:: ([\s\S]*))?$/.exec(data.message)
  if (preparing) return new VolumePreparingError(preparing[1])
  return new VolumeError(data.message, data.fields.status as VolumeError['status'], typeof data.fields.retryAfter === 'number' ? data.fields.retryAfter : undefined)
}

/**
 * A drive as every place but the task manager object sees it. What the drive is (its type, its
 * labels, how it is mounted) comes from `made`, the volume this process would make, which is never
 * asked to do anything here. What the drive does is a call to the task manager object.
 */
class TaskManagerVolume extends BaseMountableVolume<unknown> {
  readonly type: VolumeType
  readonly cacheMode: VolumeCacheMode
  override readonly caseInsensitive: boolean
  override readonly ignoreSize: boolean
  override readonly readOnly: boolean
  override readonly dirCacheSeconds: number | null

  constructor(
    private readonly env: TaskManagerEnv,
    private readonly row: StoredVolume,
    private readonly agentSlug: string | undefined,
    private readonly made: BaseMountableVolume<unknown>,
  ) {
    super(made.id, made.name, made.config)
    this.type = made.type
    this.cacheMode = made.cacheMode
    this.caseInsensitive = made.caseInsensitive
    this.ignoreSize = made.ignoreSize
    this.readOnly = made.readOnly
    this.dirCacheSeconds = made.dirCacheSeconds
  }

  override get hostPath(): string | null { return this.made.hostPath }
  override get sourceLabel(): string | null { return this.made.sourceLabel }
  override get agentNote(): string | null { return this.made.agentNote }
  override get attention(): VolumeAttention | null { return attentions.get(this.row.id) ?? null }

  private async call<T>(call: VolumeCall): Promise<T> {
    const outcome = await callVolumeInTaskManager(this.env, this.row, this.agentSlug, call)
    if ('attention' in outcome) attentions.set(this.row.id, outcome.attention ?? null)
    if ('error' in outcome) throw thrown(outcome.error)
    return outcome.value as T
  }

  list(path: string): Promise<VolumeEntry[]> { return this.call({ op: 'list', path }) }
  stat(path: string): Promise<VolumeEntry> { return this.call({ op: 'stat', path }) }
  override health(): Promise<VolumeEntry> { return this.call({ op: 'health' }) }
  override whenReady(): Promise<void> { return this.call({ op: 'whenReady' }) }

  /** Not waited for, as its caller cannot wait: a read the new mount makes before this lands is forgotten with the old mount's. */
  override remounted(): void {
    background(this.call({ op: 'remounted' }), { name: 'task-manager-volume.remounted' })
  }

  async read(path: string): Promise<VolumeFile> {
    const size = await this.call<number>({ op: 'size', path })
    return { size, stream: (range) => this.call<ReadableStream<Uint8Array>>({ op: 'bytes', path, range }), close: async () => {} }
  }

  /** No signal crosses to the object: a client that stops sending ends the body, and the write with it. */
  async write(path: string, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    await this.call({ op: 'write', path, body })
  }

  delete(path: string): Promise<void> { return this.call({ op: 'delete', path }) }
  mkdir(path: string): Promise<void> { return this.call({ op: 'mkdir', path }) }
  move(from: string, to: string): Promise<void> { return this.call({ op: 'move', from, to }) }
}
