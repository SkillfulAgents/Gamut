/**
 * One agent's saved workspace: its files while no container holds them. Each file is one R2
 * object whose key is the file's path, with its mode and time as the object's metadata. A link is
 * an object with no bytes that names its target, and a folder is an object whose key ends in `/`.
 * Nothing else records the files: the keys are the workspace.
 *
 * A running container leaves some files in R2 and reads them there when the agent uses them (its
 * cold files), so those objects stay as they are until the container is gone. A change it saves
 * at such a path is held beside the files, under `held/`, and applied once it has exited (applyHeld).
 *
 * AgentDurableObject decides when the saved files may change: one change at a time, and only
 * while the agent's container does not hold the files. A running container saves its own changes
 * through the Worker (serveWorkspaceRequest).
 */
import type { R2Bucket, R2Object } from 'cloudflare:workers'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { ByteRange, StoredEntry } from '../cloudflare-container-control'

// Modes of a file and of a folder first made while the agent sleeps, and of a file saved with none.
const NEW_FILE_MODE = 0o644
const NEW_FOLDER_MODE = 0o755
// The part size of a streamed write: R2 takes parts of one size, at least 5 MiB, but the last.
const STREAM_PART_BYTES = 8 * 1024 * 1024
// Links followed in a row before a path counts as not found, as a filesystem gives up on a loop.
const MAX_LINK_HOPS = 8
// R2 takes no longer key.
const MAX_KEY_BYTES = 1024

/** One entry of the saved workspace, as a restore sends it to the container. */
export type WorkspaceFile = {
  path: string
  size: number
  mode: number
  mtimeMs?: number
  kind?: 'file' | 'symlink' | 'dir'
  /** A symlink's target. */
  target?: string | null
}

/** A saved entry's place under the files: its path, with `/` at the end for a folder. */
export const savedKey = (file: Pick<WorkspaceFile, 'path' | 'kind'>): string => (file.kind === 'dir' ? `${file.path}/` : file.path)

/** A saved object's metadata: an octal mode and a time in ms, or a link's target. */
function metadataOf(file: Pick<WorkspaceFile, 'mode' | 'mtimeMs' | 'kind' | 'target'>): Record<string, string> {
  if (file.kind === 'symlink') return { link: file.target ?? '' }
  return { mode: file.mode.toString(8), ...(file.mtimeMs ? { mtime: String(Math.round(file.mtimeMs)) } : {}) }
}

/** The entry an object under the files stands for; `key` is its place there. */
function savedFile(key: string, object: R2Object): WorkspaceFile {
  const { mode, mtime, link } = object.customMetadata ?? {}
  if (link !== undefined) return { path: key, size: 0, mode: 0o777, kind: 'symlink', target: link }
  const folder = key.endsWith('/')
  return {
    path: folder ? key.slice(0, -1) : key,
    size: object.size,
    mode: mode === undefined ? (folder ? NEW_FOLDER_MODE : NEW_FILE_MODE) : parseInt(mode, 8) & 0o7777,
    ...(mtime === undefined ? {} : { mtimeMs: Number(mtime) }),
    kind: folder ? 'dir' : 'file',
  }
}

export class SavedWorkspace {
  private readonly files: string
  private readonly held: string

  constructor(
    private readonly bucket: R2Bucket,
    private readonly objectId: string,
  ) {
    this.files = `agents/${objectId}/files/`
    this.held = `agents/${objectId}/held/`
  }

  /** A file, a folder's children, or null when neither exists. A link to a file reads as that file, at the link's path. */
  async entry(rel: string): Promise<StoredEntry | StoredEntry[] | null> {
    const file = rel ? await this.fileAt(rel) : null
    if (file) return fileEntry(rel, file.object)
    const prefix = this.files + (rel ? `${rel}/` : '')
    const children: StoredEntry[] = []
    let exists = !rel
    for await (const page of this.pages(prefix, '/')) {
      exists ||= page.objects.length > 0 || page.delimitedPrefixes.length > 0
      for (const object of page.objects) {
        // Not the folder's own object, and links are not listed while asleep: one is read through to its file (fileAt).
        if (object.key === prefix || object.customMetadata?.link !== undefined) continue
        children.push(fileEntry(object.key.slice(this.files.length), object))
      }
      for (const folder of page.delimitedPrefixes) {
        const path = folder.slice(this.files.length, -1)
        children.push({ name: path.slice(path.lastIndexOf('/') + 1), path, type: 'directory' })
      }
    }
    return exists ? children.sort((a, b) => (a.path < b.path ? -1 : 1)) : null
  }

  // Streamed, not read whole: a large file would not fit in the object's memory.
  async read(rel: string, range?: ByteRange): Promise<{ size: number; stream: ReadableStream<Uint8Array> } | null> {
    const file = await this.fileAt(rel)
    if (!file) return null
    const size = file.object.size
    // A range that starts at or past the end reads nothing, and one that ends past it stops at the end, as a file read does.
    if (range && range.start >= size) return { size, stream: new ReadableStream({ start: (controller) => controller.close() }) }
    const r2Range = range && { offset: range.start, ...(range.end === undefined ? {} : { length: Math.min(range.end, size - 1) - range.start + 1 }) }
    const object = await this.bucket.get(this.files + file.path, r2Range ? { range: r2Range } : undefined)
    return object ? { size, stream: object.body } : null
  }

  /**
   * The file at `rel`, or the one the link there leads to, following links in a row, inside the
   * workspace. Null for anything else: nothing there, a folder, a link out of the workspace or to a folder, or a loop.
   */
  private async fileAt(rel: string): Promise<{ path: string; object: R2Object } | null> {
    let path = rel
    for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
      const object = await this.bucket.head(this.files + path)
      if (!object) return null
      const target = object.customMetadata?.link
      if (target === undefined) return { path, object }
      const next = linkTarget(path, target)
      if (next === null) return null
      path = next
    }
    return null
  }

  /** Writes one file, with `mode` or else the mode it had. */
  async write(rel: string, bytes: Uint8Array, mode?: number): Promise<void> {
    await this.refuseWrite(rel)
    await this.bucket.put(this.files + rel, bytes, { customMetadata: await this.writtenNow(rel, mode) })
  }

  /** Writes one file from a stream, never holding it whole: it goes to R2 in parts of one size. */
  async writeStream(rel: string, body: ReadableStream<Uint8Array>, mode?: number): Promise<void> {
    await this.refuseWrite(rel)
    const upload = await this.bucket.createMultipartUpload(this.files + rel, { customMetadata: await this.writtenNow(rel, mode) })
    const parts: Awaited<ReturnType<typeof upload.uploadPart>>[] = []
    let buffer = new Uint8Array(STREAM_PART_BYTES)
    let filled = 0
    const send = async (bytes: Uint8Array) => {
      parts.push(await upload.uploadPart(parts.length + 1, bytes))
    }
    try {
      const reader = body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (let offset = 0; offset < value.byteLength;) {
          const taken = Math.min(STREAM_PART_BYTES - filled, value.byteLength - offset)
          buffer.set(value.subarray(offset, offset + taken), filled)
          filled += taken
          offset += taken
          if (filled === STREAM_PART_BYTES) {
            await send(buffer)
            buffer = new Uint8Array(STREAM_PART_BYTES)
            filled = 0
          }
        }
      }
      if (filled > 0 || parts.length === 0) await send(buffer.subarray(0, filled))
      await upload.complete(parts)
    } catch (error) {
      await upload.abort().catch(() => {})
      throw error
    }
  }

  /** Adds bytes to the end of a file, or makes it. */
  async append(rel: string, bytes: Uint8Array): Promise<void> {
    const current = await this.read(rel)
    const before = current ? new Uint8Array(await new Response(current.stream).arrayBuffer()) : new Uint8Array()
    const next = new Uint8Array(before.byteLength + bytes.byteLength)
    next.set(before)
    next.set(bytes, before.byteLength)
    await this.write(rel, next)
  }

  /** Keeps an empty folder, unless something is already at the path or under it. */
  async mkdir(rel: string): Promise<void> {
    const parent = await this.nonFolderParent(rel)
    if (parent) throw new WorkspaceFileError('not-a-directory', `Cannot make the folder ${rel}: ${parent} is not a folder`)
    const taken = (await this.bucket.head(this.files + rel)) !== null || (await this.isFolder(rel))
    if (!taken) await this.bucket.put(`${this.files}${rel}/`, new Uint8Array(), { customMetadata: metadataOf({ mode: NEW_FOLDER_MODE, mtimeMs: Date.now() }) })
  }

  /** Removes a file, or a folder with everything under it. */
  async remove(rel: string): Promise<void> {
    await this.bucket.delete(this.files + rel)
    await this.deleteUnder(`${this.files}${rel}/`)
  }

  /** Every saved entry, as a restore sends them to the container. */
  async list(): Promise<WorkspaceFile[]> {
    const files: WorkspaceFile[] = []
    for await (const page of this.pages(this.files)) {
      for (const object of page.objects) files.push(savedFile(object.key.slice(this.files.length), object))
    }
    return files
  }

  /** The bytes of the object at `key`, as the container reads a file it restores or left in R2. */
  bytes(key: string, range?: { offset: number; length: number }): Promise<{ body: ReadableStream<Uint8Array> } | null> {
    return this.bucket.get(this.files + key, range ? { range } : undefined)
  }

  /**
   * Saves one entry of the running container: a file's `body`, of `file.size` bytes, or a link or
   * a folder, which have none. R2 keeps a file only when its body is that long. `held`: at a path
   * whose object the container still reads, so the entry waits beside it (applyHeld).
   */
  async save(file: WorkspaceFile, body: ReadableStream<Uint8Array> | null, held: boolean): Promise<void> {
    const bytes = file.kind === undefined || file.kind === 'file' ? body?.pipeThrough(new FixedLengthStream(file.size)) : undefined
    await this.bucket.put((held ? this.held : this.files) + savedKey(file), bytes ?? new Uint8Array(), { customMetadata: metadataOf(file) })
  }

  /** Deletes the objects at these keys: files and links by their path, a folder by its path and `/`. */
  async removeKeys(keys: string[]): Promise<void> {
    await this.bucket.delete(keys.map((key) => this.files + key))
  }

  /** Holds the removal of the file at a path whose object the container still reads (applyHeld). */
  async holdRemoval(path: string): Promise<void> {
    await this.bucket.put(this.held + path, new Uint8Array(), { customMetadata: { removed: '1' } })
  }

  /**
   * Applies what a container held at the paths of its cold files: each held entry replaces the
   * file, and a held removal deletes it. For when that container is gone: until then it reads the
   * files' objects, also for a file the agent moved, whose bytes stay where the start found them.
   */
  async applyHeld(): Promise<void> {
    for await (const page of this.pages(this.held)) {
      for (const held of page.objects) {
        const key = this.files + held.key.slice(this.held.length)
        if (held.customMetadata?.removed !== undefined) {
          await this.bucket.delete(key)
          continue
        }
        const object = await this.bucket.get(held.key)
        if (object) await this.bucket.put(key, object.body.pipeThrough(new FixedLengthStream(object.size)), { customMetadata: object.customMetadata })
      }
      if (page.objects.length > 0) await this.bucket.delete(page.objects.map((object) => object.key))
    }
  }

  /** Deletes everything saved for the agent. */
  async purge(): Promise<void> {
    await this.deleteUnder(`agents/${this.objectId}/`)
  }

  /** False for a key R2 cannot hold. */
  fits(key: string): boolean {
    return new TextEncoder().encode(this.files + key).byteLength <= MAX_KEY_BYTES
  }

  /** The metadata of a file written now, with `mode` or else the mode the file there had. */
  private async writtenNow(rel: string, mode?: number): Promise<Record<string, string>> {
    const previous = mode === undefined ? await this.bucket.head(this.files + rel) : null
    const kept = previous && previous.customMetadata?.link === undefined ? savedFile(rel, previous).mode : undefined
    return metadataOf({ mode: mode ?? kept ?? NEW_FILE_MODE, mtimeMs: Date.now() })
  }

  /** As the agent's disk would refuse it: the saved workspace cannot hold a file and a folder at one path. */
  private async refuseWrite(rel: string): Promise<void> {
    const [parent, isFolder] = await Promise.all([this.nonFolderParent(rel), this.isFolder(rel)])
    if (parent) throw new WorkspaceFileError('not-a-directory', `Cannot write ${rel}: ${parent} is not a folder`)
    if (isFolder) throw new WorkspaceFileError('not-a-file', `Cannot write ${rel}: it is a folder`)
  }

  /** True when a folder is at `rel`: its own object, or anything under it. */
  private async isFolder(rel: string): Promise<boolean> {
    return (await this.bucket.list({ prefix: `${this.files}${rel}/`, limit: 1 })).objects.length > 0
  }

  /** The nearest folder above `rel` that the saved workspace holds as a file or a link; null when there is none. */
  private async nonFolderParent(rel: string): Promise<string | null> {
    const parts = rel.split('/')
    const parents = Array.from({ length: parts.length - 1 }, (_, i) => parts.slice(0, parts.length - 1 - i).join('/'))
    const objects = await Promise.all(parents.map((parent) => this.bucket.head(this.files + parent)))
    return parents.find((_, i) => objects[i] !== null) ?? null
  }

  private async deleteUnder(prefix: string): Promise<void> {
    for await (const page of this.pages(prefix)) {
      if (page.objects.length > 0) await this.bucket.delete(page.objects.map((object) => object.key))
    }
  }

  /** The objects under `prefix`, a page at a time, each with its metadata. With `delimiter`, only what is right under it. */
  private async *pages(prefix: string, delimiter?: string) {
    let cursor: string | undefined
    do {
      const page = await this.bucket.list({ prefix, cursor, delimiter, include: ['customMetadata'] })
      yield page
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
}

export function isList<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(isItem)
}

/** A path inside the workspace: relative, with no empty, `.` or `..` part. */
export function isWorkspacePath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** A saved entry's key: a path inside the workspace, with `/` at the end for a folder. */
export function isSavedKey(value: unknown): value is string {
  return typeof value === 'string' && isWorkspacePath(value.endsWith('/') ? value.slice(0, -1) : value)
}

/** Where a link at `rel` points, as a workspace path, or null when it points outside the workspace. */
export function linkTarget(rel: string, target: string): string | null {
  let rest = target
  if (rest === '/workspace' || rest.startsWith('/workspace/')) rest = rest.slice('/workspace/'.length)
  else if (rest.startsWith('/')) return null
  const parts = target.startsWith('/') ? [] : rel.split('/').slice(0, -1)
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(part)
  }
  return parts.length ? parts.join('/') : null
}

function fileEntry(path: string, object: R2Object): StoredEntry {
  const { size, mode, mtimeMs } = savedFile(path, object)
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    type: 'file',
    size,
    mode,
    ...(mtimeMs ? { modifiedAt: new Date(mtimeMs).toISOString() } : {}),
  }
}
