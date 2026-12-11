import type { ByteRange, FileKind } from '@shared/lib/agent-actor/types'
import type { VolumeAttention, VolumeCacheMode, VolumeType } from '@shared/lib/types/mount'
import { VolumeError } from './volume-error'

/** One entry of a volume, with what a WebDAV listing reports. `name` is '' for the volume root. */
export interface VolumeEntry {
  name: string
  kind: FileKind
  size: number
  mtimeMs: number
}

/**
 * A file opened for reading: its size and bytes come from the same open. Call `stream` once, which
 * releases the open when it ends, or `close` when sending no body. Await stream
 * establishment before sending HTTP headers so remote failures retain their status.
 */
export interface VolumeFile {
  size: number
  stream(range?: ByteRange): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>
  close(): Promise<void>
}

/** Where a volume appears in the container. */
export function mountPathOf(name: string): string {
  return `/mounts/${name}`
}

/**
 * A volume: one source's files, mounted in the container at its mount path. Each source is a subclass
 * that owns its `config`. Paths arrive normalized: relative to the volume root, '' being the root, with
 * no `.` or `..` segments. Failures are `WorkspaceFileError`s: `not-found` for a missing path, and for a
 * missing parent on write or mkdir; `not-a-directory` for a move into a folder that is not there;
 * `not-a-file` for a write onto a folder; `already-exists` for mkdir onto an entry; `not-empty` for
 * deleting a full folder; `not-accessible` for an entry the source will not serve. The root is never
 * made, removed, moved or replaced: a subclass refuses those with `invalid-path`.
 */
export abstract class BaseMountableVolume<C> {
  abstract readonly type: VolumeType
  abstract readonly cacheMode: VolumeCacheMode
  /** Case semantics belong to the source, independently of its cache policy. */
  readonly caseInsensitive: boolean = false
  /** Whether the source can store an upload at a size other than the bytes sent. */
  readonly ignoreSize: boolean = false
  readonly readOnly: boolean = false
  /** How long the mount trusts a folder listing, when the cache policy's default is wrong for the source. */
  readonly dirCacheSeconds: number | null = null
  /** Set when the container holds the volume as a git clone instead of mounting it. */
  readonly git: { branch: string; path: string } | null = null

  constructor(readonly id: string, readonly name: string, readonly config: C) {}

  get mountPath(): string {
    return mountPathOf(this.name)
  }

  /** The volume's folder on the machine that runs the agent, or null for a source that has none. */
  get hostPath(): string | null {
    return null
  }

  /** What the card shows for a remote source, or null for a source whose host path says it. */
  get sourceLabel(): string | null {
    return null
  }

  /** Changes that have not reached the source, or null. */
  get attention(): VolumeAttention | null {
    return null
  }

  /** What an agent must know before writing to a drive of this type, said once in its prompt, or null. The same for every drive of the type. */
  get agentNote(): string | null {
    return null
  }

  /** What an agent must know about this one drive, said even when it is read only, or null. */
  get driveNote(): string | null {
    return null
  }

  abstract list(path: string): Promise<VolumeEntry[]>
  abstract stat(path: string): Promise<VolumeEntry>
  /** Advisory root health for settings and mount status. Remote drivers may cache it. */
  health(): Promise<VolumeEntry> { return this.stat('') }
  /** Settles once the volume can be mounted, or once its attempt to get there ends. Only a source copied first waits. */
  whenReady(): Promise<void> { return Promise.resolve() }
  /** The agent's container just mounted this volume afresh, holding nothing from its earlier mounts. */
  remounted(): void {}
  abstract read(path: string): Promise<VolumeFile>
  /** Replace a whole file. `signal` aborts when the client stops waiting for the write. */
  abstract write(path: string, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<void>
  /** Remove a file or an empty folder. */
  abstract delete(path: string): Promise<void>
  abstract mkdir(path: string): Promise<void>
  abstract move(from: string, to: string): Promise<void>

  /** Where the container's git reaches the repository of a volume with `git`, the header the host sends there, and the account it acts as. */
  async gitRemote(): Promise<{ url: string; authorization: string; accountId: string }> {
    throw new VolumeError('Not a git drive', 403)
  }

  /** The repository refused or redirected what `gitRemote()` gave, so the next one is fetched anew. */
  forgetGitRemote(): void {}
}
