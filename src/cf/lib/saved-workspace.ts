/**
 * One agent's saved workspace: its files while no container holds them. Each file's bytes are in
 * R2 under their content hash, and never change once they are stored. The list of files (path,
 * hash, size, mode, time) is one more R2 object. A change stores the new bytes first and then
 * writes the list in one put, which R2 does whole or not at all: a change that fails leaves the
 * previous list, and with it the previous workspace, complete.
 *
 * The list object also names the bytes a container uploads before a file uses them (`pending`), so
 * a save that fails leaves nothing behind, and the bytes a running container reads in R2 (`cold`).
 *
 * This class reads and changes that record. Its owner, AgentDurableObject, decides when a change
 * may happen: one at a time, and only while the agent's container does not hold the files.
 */
import type { R2Bucket } from 'cloudflare:workers'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { ByteRange, StoredEntry } from '../cloudflare-container-control'
import { fileListSchema } from './saved-workspace-schema'

// Modes of a file and of a folder first made while the agent sleeps.
const NEW_FILE_MODE = 0o644
const NEW_FOLDER_MODE = 0o755
// The part size of a streamed write: R2 takes parts of one size, at least 5 MiB, but the last.
const STREAM_PART_BYTES = 8 * 1024 * 1024
// R2 takes at most 5 GiB, less 5 MiB, in one put. A file above this goes to R2 in parts.
const SINGLE_PUT_MAX_BYTES = 4 * 1024 ** 3
// R2 deletes at most 1,000 keys per call.
const DELETE_BATCH = 1000
// Links followed in a row before a path counts as not found, as a filesystem gives up on a loop.
const MAX_LINK_HOPS = 8

export type WorkspaceFile = {
  path: string
  /** Empty for a symlink or a folder. */
  hash: string
  size: number
  mode: number
  mtimeMs?: number
  /** A 'dir' entry is a folder with nothing in it. */
  kind?: 'file' | 'symlink' | 'dir'
  /** A symlink's target. */
  target?: string | null
}

/** What the container answers once it uploaded the bytes a save asked for. */
export type UploadResult = { changed: WorkspaceFile[]; skipped: string[]; removed: string[] }

/** The saved file list, as this object holds it between changes. */
type FileList = {
  /** Goes up by one with every change. */
  version: number
  files: Map<string, WorkspaceFile>
  /** Hashes whose bytes are, or are about to be, in R2 before a file uses them. */
  pending: Set<string>
  /** Hashes a start keeps only in R2 (its cold files): never dropped while the container runs. */
  cold: Set<string>
}

const hex = (digest: ArrayBuffer) => [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
const kindOf = (file: WorkspaceFile) => file.kind ?? 'file'
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** Where one agent's file bytes are kept: one object per content hash. */
export function workspaceBlobKey(objectId: string, hash: string): string {
  return `agents/${objectId}/blobs/${hash}`
}

/** Where one agent's file list is kept. */
export function workspaceListKey(objectId: string): string {
  return `agents/${objectId}/files.json`
}

export class SavedWorkspace {
  // The list as R2 holds it, read once: only this object changes it (commit), and R2 refuses a
  // write over a list that is not the one read (`etag`).
  private list: FileList | undefined
  private etag: string | undefined
  // The read of the list from R2 under way: every call that needs the list meanwhile waits for it.
  private loading: Promise<FileList> | undefined

  constructor(
    private readonly bucket: R2Bucket,
    private readonly objectId: string,
    /** The most bytes one put takes. A test passes a small one. */
    private readonly singlePutMaxBytes = SINGLE_PUT_MAX_BYTES,
  ) {}

  private async load(): Promise<FileList> {
    if (this.list) return this.list
    // One read at a time: a second one that ended after a change would put back the list from before it.
    this.loading ??= this.readList().finally(() => {
      this.loading = undefined
    })
    return this.loading
  }

  private async readList(): Promise<FileList> {
    const object = await this.bucket.get(workspaceListKey(this.objectId))
    const stored = object ? fileListSchema.parse(JSON.parse(await new Response(object.body).text())) : { version: 0, files: [] as WorkspaceFile[], pending: [] as string[], cold: [] as string[] }
    this.etag = object?.etag
    return (this.list = { version: stored.version, files: new Map(stored.files.map((file) => [file.path, file])), pending: new Set(stored.pending), cold: new Set(stored.cold) })
  }

  /**
   * Makes one change to the list: `change` edits a copy, and the copy replaces the list in R2 in
   * one put. When `change` or the put fails, the list stays as it was, here and in R2.
   */
  private async commit<T>(change: (list: FileList) => T): Promise<T> {
    const current = await this.load()
    const next: FileList = { version: current.version + 1, files: new Map(current.files), pending: new Set(current.pending), cold: new Set(current.cold) }
    const result = change(next)
    const body = JSON.stringify(fileListSchema.parse({ version: next.version, files: [...next.files.values()], pending: [...next.pending], cold: [...next.cold] }))
    const onlyIf = this.etag === undefined ? undefined : { onlyIf: { etagMatches: this.etag } }
    const written = await this.bucket.put(workspaceListKey(this.objectId), body, onlyIf).catch((error: unknown) => {
      // The write may have landed all the same: the next call reads the list in R2 again, not this copy.
      this.list = undefined
      throw error
    })
    if (!written) {
      // Something else wrote the list (an import): the next call reads it again.
      this.list = undefined
      throw new Error(`The saved file list of ${this.objectId.slice(0, 12)} changed in R2 since it was read`)
    }
    this.etag = written.etag
    this.list = next
    return result
  }

  /** A file, a folder's children, or null when neither exists. A link to a file reads as that file, at the link's path. */
  async entry(rel: string): Promise<StoredEntry | StoredEntry[] | null> {
    const { files } = await this.load()
    const linked = linkedFile(files, rel)
    if (linked) return { ...fileEntry(linked.file), name: basename(rel), path: rel }
    // Links are not listed while asleep; one is read through to its file (linkedFile).
    const file = files.get(rel)
    if (file && kindOf(file) === 'file') return fileEntry(file)
    const prefix = rel ? `${rel}/` : ''
    const children = new Map<string, StoredEntry>()
    let found = false
    for (const row of files.values()) {
      if (kindOf(row) === 'symlink' || !row.path.startsWith(prefix)) continue
      found = true
      const rest = row.path.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) children.set(row.path, kindOf(row) === 'dir' ? { name: rest, path: row.path, type: 'directory' } : fileEntry(row))
      else children.set(prefix + rest.slice(0, slash), { name: rest.slice(0, slash), path: prefix + rest.slice(0, slash), type: 'directory' })
    }
    if (!found && rel && !(file && kindOf(file) === 'dir')) return null
    return [...children.values()].sort((a, b) => (a.path < b.path ? -1 : 1))
  }

  // Streamed, not read whole: a large file would not fit in the object's memory.
  async read(rel: string, range?: ByteRange): Promise<{ size: number; stream: ReadableStream<Uint8Array> } | null> {
    const { files } = await this.load()
    const row = files.get(linkedFile(files, rel)?.file.path ?? rel)
    if (!row || kindOf(row) !== 'file') return null
    // A range that starts at or past the end reads nothing, and one that ends past it stops at the end, as a file read does.
    if (range && range.start >= row.size) return { size: row.size, stream: new ReadableStream({ start: (controller) => controller.close() }) }
    const r2Range = range && { offset: range.start, ...(range.end === undefined ? {} : { length: Math.min(range.end, row.size - 1) - range.start + 1 }) }
    const object = await this.bucket.get(this.blobKey(row.hash), r2Range ? { range: r2Range } : undefined)
    return object ? { size: row.size, stream: object.body } : null
  }

  /** Writes one file, with `mode` or else the mode it had. Returns the hashes it replaced, for the caller to drop. */
  async write(rel: string, bytes: Uint8Array, mode?: number): Promise<string[]> {
    refuseWrite((await this.load()).files, rel)
    const hash = hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
    await this.bucket.put(this.blobKey(hash), bytes)
    return this.commit((list) => record(list, [{ path: rel, hash, size: bytes.byteLength, mode: mode ?? list.files.get(rel)?.mode ?? NEW_FILE_MODE, mtimeMs: Date.now(), kind: 'file' }]))
  }

  /**
   * Writes one file from a stream, never holding it whole: into R2 under a key of its own while
   * it is hashed, then under its hash. The bytes go through this isolate twice. Returns the
   * hashes it replaced, for the caller to drop.
   */
  async writeStream(rel: string, body: ReadableStream<Uint8Array>, mode?: number): Promise<string[]> {
    refuseWrite((await this.load()).files, rel)
    const incoming = `agents/${this.objectId}/incoming/${crypto.randomUUID()}`
    const { hash, size } = await this.uploadHashed(incoming, body)
    try {
      const stored = await this.bucket.get(incoming)
      if (!stored) throw new Error(`The bytes of ${rel} are missing from R2`)
      await this.bucket.put(this.blobKey(hash), stored.body.pipeThrough(new FixedLengthStream(size)))
      return await this.commit((list) => record(list, [{ path: rel, hash, size, mode: mode ?? list.files.get(rel)?.mode ?? NEW_FILE_MODE, mtimeMs: Date.now(), kind: 'file' }]))
    } finally {
      await this.bucket.delete(incoming)
    }
  }

  /**
   * Stores the bytes a container uploads under their hash, and only when they hash to it: the file
   * can change between the container's scan and its upload. A refused upload throws and leaves any
   * stored copy as it was. Bytes too large for one put go up in parts.
   */
  async storeUpload(hash: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    if (size > this.singlePutMaxBytes) {
      await this.uploadHashed(this.blobKey(hash), body, { hash, size })
      return
    }
    await this.bucket.put(this.blobKey(hash), body.pipeThrough(new FixedLengthStream(size)), { sha256: hash })
  }

  /**
   * Streams `body` into R2 at `key` in parts of one size, hashing it on the way. With `expected`,
   * the upload is completed only when the bytes are those, and aborted otherwise: R2 shows the
   * object only once its upload is completed.
   */
  private async uploadHashed(key: string, body: ReadableStream<Uint8Array>, expected?: { hash: string; size: number }): Promise<{ hash: string; size: number }> {
    const digest = new crypto.DigestStream('SHA-256')
    const hashing = digest.getWriter()
    const upload = await this.bucket.createMultipartUpload(key)
    const parts: Awaited<ReturnType<typeof upload.uploadPart>>[] = []
    let buffer = new Uint8Array(STREAM_PART_BYTES)
    let filled = 0
    let size = 0
    const send = async (bytes: Uint8Array) => {
      parts.push(await upload.uploadPart(parts.length + 1, bytes))
    }
    try {
      const reader = body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        await hashing.write(value)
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
      await hashing.close()
      const hash = hex(await digest.digest)
      if (expected && (hash !== expected.hash || size !== expected.size)) {
        throw new Error(`The upload is ${size} bytes that hash to ${hash.slice(0, 12)}, not ${expected.size} bytes of ${expected.hash.slice(0, 12)}`)
      }
      await upload.complete(parts)
      return { hash, size }
    } catch (error) {
      await upload.abort().catch(() => {})
      throw error
    }
  }

  /** Adds bytes to the end of a file, or makes it. Returns the hashes it replaced, for the caller to drop. */
  async append(rel: string, bytes: Uint8Array): Promise<string[]> {
    const current = await this.read(rel)
    const before = current ? new Uint8Array(await new Response(current.stream).arrayBuffer()) : new Uint8Array()
    const next = new Uint8Array(before.byteLength + bytes.byteLength)
    next.set(before)
    next.set(bytes, before.byteLength)
    return this.write(rel, next)
  }

  /** Keeps an empty folder, unless something is already at the path or under it. */
  async mkdir(rel: string): Promise<void> {
    const { files } = await this.load()
    const parent = nonFolderParent(files, rel)
    if (parent) throw new WorkspaceFileError('not-a-directory', `Cannot make the folder ${rel}: ${parent} is not a folder`)
    if (files.has(rel) || under(files, rel).length > 0) return
    await this.commit((list) => record(list, [{ path: rel, hash: '', size: 0, mode: NEW_FOLDER_MODE, mtimeMs: Date.now(), kind: 'dir' }]))
  }

  /** Removes a file, or a folder with everything under it, from the file list. Returns their hashes, for the caller to drop. */
  async remove(rel: string): Promise<string[]> {
    return this.change([rel], [])
  }

  /**
   * One change of the file list: these paths go (each with everything under it), then these
   * entries are set. Returns the hashes the change let go of, for the caller to drop.
   */
  async change(removed: string[], files: WorkspaceFile[]): Promise<string[]> {
    const { files: saved } = await this.load()
    if (files.length === 0 && removed.every((rel) => !saved.has(rel) && under(saved, rel).length === 0)) return []
    return this.commit((list) => {
      const released: string[] = []
      for (const rel of removed) {
        for (const path of [rel, ...under(list.files, rel)]) {
          const file = list.files.get(path)
          if (!file) continue
          released.push(file.hash)
          list.files.delete(path)
        }
      }
      released.push(...record(list, files))
      return [...new Set(released.filter((hash) => hash !== ''))]
    })
  }

  /** Sets these entries in the file list. Returns the hashes they replaced, for the caller to drop. */
  async record(files: WorkspaceFile[]): Promise<string[]> {
    return this.change([], files)
  }

  /** Replaces the whole file list with what a full save found. Returns the new version. */
  async replaceAll(files: WorkspaceFile[]): Promise<number> {
    return this.commit((list) => {
      list.files = new Map(files.map((file) => [file.path, listed(file)]))
      return list.version
    })
  }

  /** The whole file list, as a restore sends it to the container. */
  async files(): Promise<WorkspaceFile[]> {
    return [...(await this.load()).files.values()]
  }

  /** The hashes the saved files use. */
  async storedHashes(): Promise<string[]> {
    return [...usedHashes((await this.load()).files)]
  }

  /** Marks bytes that are, or are about to be, in R2 before a file uses them. */
  async markPending(hashes: string[]): Promise<void> {
    const { pending } = await this.load()
    if (hashes.every((hash) => pending.has(hash))) return
    await this.commit((list) => {
      for (const hash of hashes) list.pending.add(hash)
    })
  }

  /**
   * The hashes a start keeps only in R2 (its cold files). While the container runs these are never
   * dropped and count as present, since it cannot re-upload a file it did not copy to local disk: so
   * a cold file renamed across saves keeps its one copy. Set at each start, after settleCold.
   */
  async setColdHashes(hashes: string[]): Promise<void> {
    const cold = new Set(hashes.filter((hash) => hash))
    const current = (await this.load()).cold
    if (cold.size === current.size && [...cold].every((hash) => current.has(hash))) return
    await this.commit((list) => {
      list.cold = cold
    })
  }

  /**
   * Hashes of these files whose bytes this store cannot vouch for: no saved file uses them, and the
   * container has not uploaded them since it was asked. They are marked pending before the
   * container uploads them, so bytes no file ends up using are dropped (settlePending). An upload
   * counts only while its hash is still pending: a save may have dropped the bytes meanwhile.
   * Checked here, not in R2: one R2 request per new file made a save of many files take tens of seconds.
   */
  async missingBlobs(files: WorkspaceFile[], uploaded: string[]): Promise<string[]> {
    const list = await this.load()
    const sent = new Set(uploaded)
    const used = usedHashes(list.files)
    const hashes = [...new Set(files.filter((file) => kindOf(file) === 'file').map((file) => file.hash))]
    // A cold hash's bytes are in R2 already, so it is not missing even though no saved file uses it yet.
    const missing = hashes.filter((hash) => !used.has(hash) && !list.cold.has(hash) && !(sent.has(hash) && list.pending.has(hash)))
    await this.markPending(missing)
    return missing
  }

  /** A file that changed during upload gets its new hash; one that kept changing keeps its previous saved version. */
  async applyUpload(files: WorkspaceFile[], uploaded: UploadResult): Promise<WorkspaceFile[]> {
    const saved = (await this.load()).files
    const changed = new Map(uploaded.changed.map((file) => [file.path, file]))
    const removed = new Set(uploaded.removed)
    const skipped = new Set(uploaded.skipped)
    const previous = (path: string) => {
      const file = saved.get(path)
      return file && kindOf(file) === 'file' ? file : undefined
    }
    return files.flatMap((file) => {
      if (removed.has(file.path)) return []
      if (skipped.has(file.path)) return previous(file.path) ?? []
      return [changed.get(file.path) ?? file]
    })
  }

  /** Deletes the bytes of the given hashes that no file uses any more; returns how many. A cold hash
   *  is kept: its bytes are the only copy, so a rename that has not been saved yet can still need them. */
  async dropUnreferenced(hashes: string[]): Promise<number> {
    const list = await this.load()
    const used = usedHashes(list.files)
    const unused = [...new Set(hashes)].filter((hash) => hash && !list.cold.has(hash) && !used.has(hash))
    for (let i = 0; i < unused.length; i += DELETE_BATCH) await this.bucket.delete(unused.slice(i, i + DELETE_BATCH).map((hash) => this.blobKey(hash)))
    return unused.length
  }

  /** Ends the wait of every pending hash: bytes a file now uses are kept, and the rest are deleted from R2. */
  async settlePending(): Promise<void> {
    const pending = [...(await this.load()).pending]
    if (pending.length === 0) return
    // The list first: its write fails when this copy is not the list in R2, so the bytes deleted
    // after it are surely ones no saved file uses. A delete that fails leaves only unused bytes.
    await this.commit((list) => {
      for (const hash of pending) list.pending.delete(hash)
    })
    await this.dropUnreferenced(pending)
  }

  /**
   * Clears the cold set, then drops the cold bytes no file uses any more (files deleted, not moved).
   * For the next start only: the agent runs until its container exits, past a stop's full save, and
   * a move it saves then still needs the bytes.
   */
  async settleCold(): Promise<void> {
    const cold = [...(await this.load()).cold]
    if (cold.length === 0) return
    await this.commit((list) => {
      list.cold.clear()
    })
    await this.dropUnreferenced(cold)
  }

  /** Deletes everything saved: the agent's files in R2 and its file list. */
  async purge(): Promise<void> {
    const prefix = `agents/${this.objectId}/`
    let cursor: string | undefined
    do {
      const page = await this.bucket.list({ prefix, cursor })
      if (page.objects.length > 0) await this.bucket.delete(page.objects.map((object) => object.key))
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    this.list = undefined
    this.etag = undefined
  }

  private blobKey(hash: string): string {
    return workspaceBlobKey(this.objectId, hash)
  }
}

/** The paths under a folder. */
function under(files: Map<string, WorkspaceFile>, rel: string): string[] {
  const prefix = `${rel}/`
  const paths: string[] = []
  for (const path of files.keys()) if (path.startsWith(prefix)) paths.push(path)
  return paths
}

function usedHashes(files: Map<string, WorkspaceFile>): Set<string> {
  const used = new Set<string>()
  for (const file of files.values()) if (kindOf(file) === 'file') used.add(file.hash)
  return used
}

/** An entry as the list keeps it. */
function listed(file: WorkspaceFile): WorkspaceFile {
  return { path: file.path, hash: file.hash, size: file.size, mode: file.mode, mtimeMs: Math.round(file.mtimeMs ?? 0), kind: kindOf(file), ...(file.target ? { target: file.target } : {}) }
}

/** Sets these entries in a list being changed. Returns the hashes they replaced. */
function record(list: FileList, files: WorkspaceFile[]): string[] {
  const replaced: string[] = []
  for (const file of files) {
    replaced.push(...clearConflicts(list.files, file))
    const previous = list.files.get(file.path)
    if (previous?.hash && previous.hash !== file.hash) replaced.push(previous.hash)
    list.files.set(file.path, listed(file))
  }
  return replaced
}

/**
 * The file a link at `rel` leads to, following links in a row, when it ends at a file inside the
 * workspace. Null for anything else: no link there, a link out of the workspace, to a folder, or a loop.
 */
function linkedFile(files: Map<string, WorkspaceFile>, rel: string): { file: WorkspaceFile } | null {
  let path = rel
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    const row = files.get(path)
    if (!row) return null
    if (kindOf(row) === 'file') return path === rel ? null : { file: row }
    if (kindOf(row) !== 'symlink' || !row.target) return null
    const next = linkTarget(path, row.target)
    if (next === null) return null
    path = next
  }
  return null
}

/** As the agent's disk would refuse it: the saved workspace cannot hold a file and a folder at one path. */
function refuseWrite(files: Map<string, WorkspaceFile>, rel: string): void {
  const parent = nonFolderParent(files, rel)
  if (parent) throw new WorkspaceFileError('not-a-directory', `Cannot write ${rel}: ${parent} is not a folder`)
  const here = files.get(rel)
  if ((here && kindOf(here) === 'dir') || under(files, rel).length > 0) throw new WorkspaceFileError('not-a-file', `Cannot write ${rel}: it is a folder`)
}

/** The nearest folder above `rel` that the saved workspace holds as a file or a link; null when there is none. */
function nonFolderParent(files: Map<string, WorkspaceFile>, rel: string): string | null {
  const parts = rel.split('/')
  for (let depth = parts.length - 1; depth > 0; depth--) {
    const parent = parts.slice(0, depth).join('/')
    const file = files.get(parent)
    if (file && kindOf(file) !== 'dir') return parent
  }
  return null
}

/**
 * Removes the saved entries a new entry cannot share a workspace with: a file or link where one
 * of its folders is, and everything under a path that is now a file or a link. A path can change
 * between a file and a folder inside one batch of changes, and a list that kept both would fail
 * every later restore. Returns the hashes of what it removed.
 */
function clearConflicts(files: Map<string, WorkspaceFile>, file: WorkspaceFile): string[] {
  const hashes: string[] = []
  for (let parent = nonFolderParent(files, file.path); parent; parent = nonFolderParent(files, file.path)) {
    hashes.push(files.get(parent)!.hash)
    files.delete(parent)
  }
  if (kindOf(file) !== 'dir') {
    for (const path of under(files, file.path)) {
      hashes.push(files.get(path)!.hash)
      files.delete(path)
    }
  }
  return hashes.filter((hash) => hash !== '')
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

function fileEntry(file: WorkspaceFile): StoredEntry {
  return {
    name: basename(file.path),
    path: file.path,
    type: 'file',
    size: file.size,
    mode: file.mode,
    ...(file.mtimeMs ? { modifiedAt: new Date(file.mtimeMs).toISOString() } : {}),
  }
}
