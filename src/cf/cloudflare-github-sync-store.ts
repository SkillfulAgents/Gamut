/**
 * A GitHub drive's copy, pull stage, kept versions and sync records in R2 (the HOST_FILES bucket),
 * where the disk store of github-sync-store.ts keeps them in the data dir: a Worker's disk does not
 * outlive a request, and an object's does not outlive half a minute without one.
 *
 * Under `github-drives/<drive id>/`: `sync.json`, `edits.json`, `trees.json`, `versions/<sha>`, and
 * the two trees `copy/` and `pull/`. A file is one object at its path. R2 has no folders, so a
 * folder is an empty object whose key ends with `/`: an empty folder stays, as on a disk, and
 * whether a folder is there is one head.
 *
 * One process uses a drive's store (the sync's lock is in that process's memory, see
 * task-manager-volume.ts), so nothing here guards against a second writer.
 */
import { createHash } from 'node:crypto'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { Parser } from 'tar'
import type { ZodType } from 'zod'
import type { R2Bucket, R2MultipartUpload, R2Object, R2UploadedPart } from 'cloudflare:workers'
import type { ByteRange } from '@shared/lib/agent-actor/types'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { VolumeEntry, VolumeFile } from '@shared/lib/volumes/base-mountable-volume'
import type { GithubTrees } from '@shared/lib/volumes/github-client'
import { githubEditsSchema, githubSyncStateSchema, githubTreesSchema, type GithubEdits, type SyncState } from '@shared/lib/volumes/github-schema'
import { emptyEdits, emptySyncState } from '@shared/lib/volumes/github-sync-state'
import type { GithubCopy, GithubSyncStore, GithubTree } from '@shared/lib/volumes/github-sync-store'
import { VolumePreparingError } from '@shared/lib/volumes/volume-error'

const DRIVES_PREFIX = 'github-drives/'
/** A larger upload goes to R2 in parts of this size (R2 takes parts of one size, 5 MiB or more). */
const PART_BYTES = 8 * 1024 * 1024
/** The most keys R2 deletes in one call. */
const DELETE_KEYS = 1000
/** How many folders of a listing are looked up at once: a Worker waits on six connections at a time. */
const LOOKUPS = 4
const NO_BYTES = new Uint8Array(0)
const ROOT_REFUSAL = 'The volume root cannot be made, replaced, removed or moved'

/** An error with Node's code for it, which the sync's rules branch on (`errnoCode`). */
function errno(code: 'ENOENT' | 'ENOTDIR' | 'EISDIR' | 'ENOTEMPTY' | 'EEXIST', at: string): Error {
  return Object.assign(new Error(`${code}: ${at || '/'}`), { code })
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export class CloudflareGithubSyncStore implements GithubSyncStore {
  private readonly root: string
  private opened = false
  private readonly mounted: GithubCopy = {
    list: (path) => this.listCopy(path),
    stat: (path) => this.statCopy(path),
    read: (path) => this.readCopy(path),
    write: (path, body) => this.writeCopy(path, body),
    delete: (path) => this.deleteCopy(path),
    mkdir: (path) => this.mkdirCopy(path),
    move: (from, to) => this.moveCopy(from, to),
  }

  constructor(private readonly bucket: R2Bucket, drive: { id: string }) {
    if (!drive.id || drive.id === '.' || drive.id === '..' || /[/\\]/.test(drive.id)) throw new Error(`Invalid GitHub drive id: ${drive.id}`)
    this.root = `${DRIVES_PREFIX}${drive.id}/`
  }

  get copy(): GithubCopy {
    if (!this.opened) throw new VolumePreparingError()
    return this.mounted
  }

  // Keys

  private fileKey(tree: GithubTree, name: string): string {
    return `${this.root}${tree}/${name}`
  }

  private folderKey(tree: GithubTree, name: string): string {
    return name ? `${this.root}${tree}/${name}/` : `${this.root}${tree}/`
  }

  private async fileAt(tree: GithubTree, name: string): Promise<R2Object | null> {
    return name ? this.bucket.head(this.fileKey(tree, name)) : null
  }

  private folderAt(tree: GithubTree, name: string): Promise<R2Object | null> {
    return this.bucket.head(this.folderKey(tree, name))
  }

  private async under(prefix: string): Promise<R2Object[]> {
    const found: R2Object[] = []
    let cursor: string | undefined
    do {
      const page = await this.bucket.list({ prefix, cursor })
      found.push(...page.objects)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return found
  }

  private async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += DELETE_KEYS) await this.bucket.delete(keys.slice(i, i + DELETE_KEYS))
  }

  private async deleteUnder(prefix: string): Promise<void> {
    await this.deleteKeys((await this.under(prefix)).map((object) => object.key))
  }

  /** Whether anything is in the folder at `marker`, however deep. */
  private async holdsAny(marker: string): Promise<boolean> {
    return (await this.bucket.list({ prefix: marker, limit: 2 })).objects.some((object) => object.key !== marker)
  }

  /** The files and the folders directly in the folder at `marker`. */
  private async directlyIn(marker: string): Promise<{ files: R2Object[]; folders: string[] }> {
    const files: R2Object[] = []
    const folders: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.bucket.list({ prefix: marker, delimiter: '/', cursor })
      files.push(...page.objects.filter((object) => object.key !== marker))
      folders.push(...page.delimitedPrefixes)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return { files, folders }
  }

  private async copyObject(from: string, to: string): Promise<void> {
    const object = await this.bucket.get(from)
    if (!object) throw errno('ENOENT', from)
    await this.bucket.put(to, object.size ? object.body.pipeThrough(new FixedLengthStream(object.size)) : NO_BYTES)
  }

  /** Stores a stream of unknown length: whole when it is short, else in parts of one size. */
  private async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader()
    let upload: R2MultipartUpload | null = null
    const parts: R2UploadedPart[] = []
    let held: Uint8Array[] = []
    let heldBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        held.push(value)
        heldBytes += value.byteLength
        if (heldBytes < PART_BYTES) continue
        const bytes = Buffer.concat(held)
        let sent = 0
        for (; bytes.byteLength - sent >= PART_BYTES; sent += PART_BYTES) {
          upload ??= await this.bucket.createMultipartUpload(key)
          parts.push(await upload.uploadPart(parts.length + 1, bytes.subarray(sent, sent + PART_BYTES)))
        }
        held = sent < bytes.byteLength ? [bytes.subarray(sent)] : []
        heldBytes = bytes.byteLength - sent
      }
      const rest = Buffer.concat(held)
      if (!upload) return void (await this.bucket.put(key, rest))
      if (rest.byteLength) parts.push(await upload.uploadPart(parts.length + 1, rest))
      await upload.complete(parts)
    } catch (error) {
      await upload?.abort().catch(() => {})
      throw error
    } finally {
      reader.releaseLock()
    }
  }

  // Records

  /** A record as stored, or undefined when there is none. One that cannot be read rejects: it is not taken for none. */
  private async record<T>(name: string, schema: ZodType<T>): Promise<T | undefined> {
    const object = await this.bucket.get(this.root + name)
    if (!object) return undefined
    try {
      return schema.parse(JSON.parse(new TextDecoder().decode(await object.arrayBuffer())))
    } catch (error) {
      throw new Error(`The GitHub drive record ${this.root}${name} cannot be read`, { cause: error })
    }
  }

  async loadState(): Promise<SyncState> {
    return (await this.record('sync.json', githubSyncStateSchema)) ?? emptySyncState()
  }

  async saveState(state: SyncState): Promise<void> {
    await this.bucket.put(`${this.root}sync.json`, JSON.stringify(githubSyncStateSchema.parse(state)))
  }

  async loadEdits(): Promise<GithubEdits> {
    return (await this.record('edits.json', githubEditsSchema)) ?? emptyEdits()
  }

  async saveEdits(edits: GithubEdits): Promise<void> {
    await this.bucket.put(`${this.root}edits.json`, JSON.stringify(githubEditsSchema.parse(edits)))
  }

  async loadTrees(): Promise<GithubTrees> {
    try {
      return new Map(Object.entries((await this.record('trees.json', githubTreesSchema))?.trees ?? {}))
    } catch {
      return new Map()
    }
  }

  async saveTrees(trees: GithubTrees): Promise<void> {
    if (!trees.size) return this.bucket.delete(`${this.root}trees.json`)
    await this.bucket.put(`${this.root}trees.json`, JSON.stringify(githubTreesSchema.parse({ version: 1, trees: Object.fromEntries(trees) })))
  }

  // The drive as a whole

  async reset(): Promise<void> {
    await this.deleteUnder(this.folderKey('pull', ''))
    await this.deleteUnder(`${this.root}versions/`)
  }

  async open(live: () => void): Promise<{ copied: boolean; caseInsensitive: boolean }> {
    live()
    const copied = (await this.folderAt('copy', '')) !== null
    this.opened = true
    // R2 keeps two spellings of a name apart, as GitHub does.
    return { copied, caseInsensitive: false }
  }

  async remove(): Promise<void> {
    await this.deleteUnder(this.root).catch((error: unknown) => { console.warn(`[volumes] Cannot remove GitHub copy ${this.root}:`, error) })
  }

  // Kept versions

  async keepVersion(sha: string, bytes: Buffer): Promise<void> {
    await this.bucket.put(`${this.root}versions/${sha}`, bytes)
  }

  async version(sha: string): Promise<Buffer | null> {
    const object = await this.bucket.get(`${this.root}versions/${sha}`)
    return object ? Buffer.from(await object.arrayBuffer()) : null
  }

  dropVersion(sha: string): Promise<void> {
    return this.bucket.delete(`${this.root}versions/${sha}`)
  }

  // The two trees, as the sync's own steps use them

  async read(tree: GithubTree, name: string): Promise<Buffer> {
    const object = name ? await this.bucket.get(this.fileKey(tree, name)) : null
    if (!object) throw errno((await this.folderAt(tree, name)) ? 'EISDIR' : 'ENOENT', name)
    return Buffer.from(await object.arrayBuffer())
  }

  /** R2 keeps no file mode. The sync reads a mode from its state, never from the copy. */
  async write(tree: GithubTree, name: string, bytes: Buffer): Promise<void> {
    await this.bucket.put(this.fileKey(tree, name), bytes)
  }

  async sha(tree: GithubTree, name: string): Promise<string> {
    const object = name ? await this.bucket.get(this.fileKey(tree, name)) : null
    if (!object) throw errno((await this.folderAt(tree, name)) ? 'EISDIR' : 'ENOENT', name)
    const hash = createHash('sha1').update(`blob ${object.size}\0`)
    const reader = object.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
    }
    return hash.digest('hex')
  }

  async makeFolder(tree: GithubTree, name: string): Promise<void> {
    if (await this.folderAt(tree, name)) return
    const parts = name ? name.split('/') : []
    for (let i = 0; i <= parts.length; i++) {
      const path = parts.slice(0, i).join('/')
      if (await this.fileAt(tree, path)) throw errno(i === parts.length ? 'EEXIST' : 'ENOTDIR', path)
      if (!(await this.folderAt(tree, path))) await this.bucket.put(this.folderKey(tree, path), NO_BYTES)
    }
  }

  clear(tree: GithubTree): Promise<void> {
    return this.deleteUnder(this.folderKey(tree, ''))
  }

  /**
   * The archive is read a piece at a time, and the files a piece completes are stored before the
   * next piece is read: the memory in use is those files, not the repository. One file is held
   * whole while it is stored.
   */
  async extract(tree: GithubTree, archive: NodeReadableStream, strip: number, keep: (name: string, file: boolean) => boolean): Promise<void> {
    const folders = new Set<string>()
    const storing: Promise<unknown>[] = []
    const parser = new Parser({
      strict: true,
      onReadEntry: (entry) => {
        const file = entry.type === 'File'
        const path = entry.path.split('/').slice(strip)
        if (!keep(entry.path, file) || !file || !path.length || path.some((part) => part === '' || part === '.' || part === '..')) return void entry.resume()
        const chunks: Buffer[] = []
        entry.on('data', (chunk: Buffer) => chunks.push(chunk))
        entry.on('end', () => {
          for (let i = 1; i < path.length; i++) folders.add(path.slice(0, i).join('/'))
          const stored = this.bucket.put(this.fileKey(tree, path.join('/')), Buffer.concat(chunks))
          // Awaited below; a failure must not be an unhandled rejection before then.
          stored.catch(() => {})
          storing.push(stored)
        })
      },
    })
    const parsed = new Promise<void>((resolve, reject) => {
      parser.on('end', resolve)
      parser.on('error', reject)
    })
    parsed.catch(() => {})
    const reader = (archive as unknown as ReadableStream<Uint8Array>).getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        parser.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        await Promise.all(storing.splice(0))
      }
      parser.end()
      await parsed
      await Promise.all(storing.splice(0))
    } finally {
      reader.releaseLock()
    }
    // Parents first, so each folder costs one lookup and one write.
    for (const folder of [...folders].sort()) await this.makeFolder(tree, folder)
  }

  // The copy, as the sync's own steps use it

  async entry(name: string): Promise<{ folder: boolean; size: number }> {
    const file = await this.fileAt('copy', name)
    if (file) return { folder: false, size: file.size }
    if (await this.folderAt('copy', name)) return { folder: true, size: 0 }
    throw errno('ENOENT', name)
  }

  async names(name: string): Promise<string[]> {
    const marker = this.folderKey('copy', name)
    if (!(await this.bucket.head(marker))) throw errno((await this.fileAt('copy', name)) ? 'ENOTDIR' : 'ENOENT', name)
    const { files, folders } = await this.directlyIn(marker)
    return [...files.map((file) => file.key.slice(marker.length)), ...folders.map((folder) => folder.slice(marker.length, -1))]
  }

  async filesUnder(name: string): Promise<string[]> {
    const base = this.folderKey('copy', '')
    return (await this.under(this.folderKey('copy', name))).filter((object) => !object.key.endsWith('/')).map((object) => object.key.slice(base.length))
  }

  removeFile(name: string): Promise<void> {
    return this.bucket.delete(this.fileKey('copy', name))
  }

  async removeFolder(name: string): Promise<void> {
    const marker = this.folderKey('copy', name)
    if (!(await this.bucket.head(marker))) throw errno((await this.fileAt('copy', name)) ? 'ENOTDIR' : 'ENOENT', name)
    if (await this.holdsAny(marker)) throw errno('ENOTEMPTY', name)
    await this.bucket.delete(marker)
  }

  async place(name: string): Promise<void> {
    if (await this.folderAt('copy', name)) throw errno('EISDIR', name)
    await this.copyObject(this.fileKey('pull', name), this.fileKey('copy', name))
    await this.bucket.delete(this.fileKey('pull', name))
  }

  // The copy, as the drive's mounts use it

  private async parentIsFolder(path: string): Promise<boolean> {
    return (await this.folderAt('copy', parentOf(path))) !== null
  }

  private async statCopy(path: string): Promise<VolumeEntry> {
    const file = await this.fileAt('copy', path)
    if (file) return { name: nameOf(path), kind: 'file', size: file.size, mtimeMs: file.uploaded.getTime() }
    const folder = await this.folderAt('copy', path)
    if (!folder) throw new WorkspaceFileError('not-found')
    return { name: nameOf(path), kind: 'directory', size: 0, mtimeMs: folder.uploaded.getTime() }
  }

  private async listCopy(path: string): Promise<VolumeEntry[]> {
    const marker = this.folderKey('copy', path)
    if (!(await this.bucket.head(marker))) throw new WorkspaceFileError((await this.fileAt('copy', path)) ? 'not-a-directory' : 'not-found')
    const { files, folders } = await this.directlyIn(marker)
    const entries: VolumeEntry[] = files.map((file) => ({ name: file.key.slice(marker.length), kind: 'file', size: file.size, mtimeMs: file.uploaded.getTime() }))
    for (let i = 0; i < folders.length; i += LOOKUPS) {
      entries.push(...await Promise.all(folders.slice(i, i + LOOKUPS).map(async (folder): Promise<VolumeEntry> => (
        { name: folder.slice(marker.length, -1), kind: 'directory', size: 0, mtimeMs: (await this.bucket.head(folder))?.uploaded.getTime() ?? 0 }
      ))))
    }
    // A name with a backslash is one no request can name, as in a folder on this machine.
    return entries.filter((entry) => !entry.name.includes('\\'))
  }

  private async readCopy(path: string): Promise<VolumeFile> {
    const file = await this.fileAt('copy', path)
    if (!file) throw new WorkspaceFileError((await this.folderAt('copy', path)) ? 'not-a-file' : 'not-found')
    let consumed = false
    return {
      size: file.size,
      stream: async (range?: ByteRange) => {
        if (consumed) throw new Error('The file was already consumed')
        consumed = true
        const object = await this.bucket.get(file.key, range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined)
        if (!object) throw new WorkspaceFileError('not-found')
        return object.body
      },
      close: async () => {},
    }
  }

  private async writeCopy(path: string, body: ReadableStream<Uint8Array>): Promise<void> {
    try {
      if (!path) throw new WorkspaceFileError('invalid-path', ROOT_REFUSAL)
      if (!(await this.parentIsFolder(path))) throw new WorkspaceFileError('not-found')
      if (await this.folderAt('copy', path)) throw new WorkspaceFileError('not-a-file')
      await this.putStream(this.fileKey('copy', path), body)
    } catch (error) {
      await body.cancel().catch(() => {})
      throw error
    }
  }

  private async deleteCopy(path: string): Promise<void> {
    if (!path) throw new WorkspaceFileError('invalid-path', ROOT_REFUSAL)
    if (await this.fileAt('copy', path)) return this.bucket.delete(this.fileKey('copy', path))
    const marker = this.folderKey('copy', path)
    if (!(await this.bucket.head(marker))) throw new WorkspaceFileError('not-found')
    if (await this.holdsAny(marker)) throw new WorkspaceFileError('not-empty')
    await this.bucket.delete(marker)
  }

  private async mkdirCopy(path: string): Promise<void> {
    if (!path) throw new WorkspaceFileError('invalid-path', ROOT_REFUSAL)
    if (!(await this.parentIsFolder(path))) throw new WorkspaceFileError('not-found')
    if ((await this.fileAt('copy', path)) || (await this.folderAt('copy', path))) throw new WorkspaceFileError('already-exists')
    await this.bucket.put(this.folderKey('copy', path), NO_BYTES)
  }

  /** R2 has no rename: each object is stored again under its new key, then the old ones are removed. */
  private async moveCopy(from: string, to: string): Promise<void> {
    if (!from || !to) throw new WorkspaceFileError('invalid-path', ROOT_REFUSAL)
    const file = await this.fileAt('copy', from)
    if (!file && !(await this.folderAt('copy', from))) throw new WorkspaceFileError('not-found')
    if (!(await this.parentIsFolder(to))) throw new WorkspaceFileError('not-a-directory', 'The destination folder does not exist')
    if (from === to) return
    const [fileThere, folderThere] = [await this.fileAt('copy', to), await this.folderAt('copy', to)]
    if (file) {
      // A file onto a folder: a conflict, as either side a folder and the other a file is on a disk.
      if (folderThere) throw new WorkspaceFileError('already-exists')
      await this.copyObject(file.key, this.fileKey('copy', to))
      return this.bucket.delete(file.key)
    }
    if (fileThere) throw new WorkspaceFileError('already-exists')
    if (to.startsWith(`${from}/`)) throw new WorkspaceFileError('invalid-path')
    const [source, target] = [this.folderKey('copy', from), this.folderKey('copy', to)]
    if (folderThere && (await this.holdsAny(target))) throw new WorkspaceFileError('not-empty')
    const moved = await this.under(source)
    for (const object of moved) await this.copyObject(object.key, target + object.key.slice(source.length))
    await this.deleteKeys(moved.map((object) => object.key))
  }
}
