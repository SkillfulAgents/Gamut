/**
 * A GitHub drive's disk (github-disk.ts) in the SQLite storage of the drive's own object: a Worker has
 * no disk that outlives a request, and what an agent changed but the drive has not pushed must outlive
 * the isolate. The object runs one thing at a time and SQLite here is synchronous, so every operation
 * below that does not wait is atomic, as its filesystem call is on a machine.
 *
 * An entry is a row at its folder and name. A file's bytes are rows of their own, named by a number no
 * other content ever has: a rename touches no bytes, and a file replaced while it is being read keeps
 * its old bytes until the reader is done.
 *
 * A file of a large repository is listed before its bytes are here: its row has their blob SHA, and a
 * negative number of its own in place of a content. The first read fetches them, and they are kept.
 */
import { createHash } from 'node:crypto'
import type { SqlStorage, SqlStorageValue } from 'cloudflare:workers'
import { entries } from 'tar'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { fromFsError } from '@shared/lib/agent-actor/local-file-ops'
import { gunzipTo } from '@shared/lib/utils/archive-extraction'
import { BaseMountableVolume, type VolumeEntry, type VolumeFile } from '@shared/lib/volumes/base-mountable-volume'
import type { DiskEntry, DiskFs, DiskStat, GithubDisk, MountRecords, OnDemandFiles } from '@shared/lib/volumes/github-disk'
import type { GithubFile } from '@shared/lib/volumes/github-schema'
import { VolumeError } from '@shared/lib/volumes/volume-error'

/** A row holds at most 2 MB. */
const CHUNK_BYTES = 1_000_000
/** A repository folder up to this size is downloaded at once, so a search through it reads it all from here. */
const DOWNLOAD_BYTES = 250_000_000
/** The tree of so many entries fits the memory an object can count on. */
const MAX_ENTRIES = 60_000
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS entry (folder TEXT NOT NULL, name TEXT NOT NULL, content INTEGER, size INTEGER NOT NULL, mode INTEGER NOT NULL, mtime INTEGER NOT NULL, sha TEXT, PRIMARY KEY (folder, name)) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS entry_content ON entry (content)',
  'CREATE TABLE IF NOT EXISTS content (id INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (id, part))',
  'CREATE TABLE IF NOT EXISTS download (attempts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS record (kind TEXT NOT NULL, mount TEXT NOT NULL, path TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, mount, path)) WITHOUT ROWID',
]
/** `content` is null for a folder, and below zero for a file whose bytes are still on GitHub, under `sha`. */
type Row = { folder: string; name: string; content: number | null; size: number; mode: number; mtime: number; sha: string | null }

const failure = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code })
const join = (folder: string, name: string) => `${folder}/${name}`
function split(path: string): [folder: string, name: string] {
  const slash = path.lastIndexOf('/')
  return [path.slice(0, slash), path.slice(slash + 1)]
}

export class GithubObjectDisk implements GithubDisk {
  readonly fs: DiskFs
  readonly records: MountRecords
  readonly onDemand: OnDemandFiles
  private nextContent: number
  private nextListed: number
  /** Bytes on their way from GitHub, by the listed file's number: every reader of a file waits for one fetch. */
  private readonly arriving = new Map<number, Promise<void>>()
  /** Content being read, by how many readers; and content no entry has any more that waits for them. */
  private readonly readers = new Map<number, number>()
  private readonly unowned = new Set<number>()

  constructor(private readonly sql: SqlStorage, readonly folder: string, private readonly bounds = { downloadBytes: DOWNLOAD_BYTES, maxEntries: MAX_ENTRIES }) {
    for (const statement of SCHEMA) sql.exec(statement)
    // What an upload left when the isolate ended under it.
    sql.exec('DELETE FROM content WHERE id NOT IN (SELECT content FROM entry WHERE content IS NOT NULL)')
    this.nextContent = (sql.exec<{ last: number | null }>('SELECT max(id) AS last FROM content').one().last ?? 0) + 1
    this.nextListed = Math.min(0, sql.exec<{ first: number | null }>('SELECT min(content) AS first FROM entry').one().first ?? 0) - 1
    this.fs = this.calls()
    this.records = recordsIn(sql)
    this.onDemand = this.listing()
  }

  // --- rows ---

  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(query, ...bindings).toArray()
  }

  private find(path: string): Row | null {
    // The drive's folder stands for itself; everything else is in it.
    if (path === this.folder) return { folder: '', name: '', content: null, size: 0, mode: 0o755, mtime: 0, sha: null }
    return this.rows<Row>('SELECT * FROM entry WHERE folder = ? AND name = ?', ...split(path))[0] ?? null
  }

  /** The entry at `path`, or Node's error for what is missing: a file where a folder should be is ENOTDIR. */
  private entry(path: string): Row {
    const row = this.find(path)
    if (row) return row
    for (let parent = split(path)[0]; parent.length > this.folder.length; parent = split(parent)[0]) {
      const found = this.find(parent)
      if (found) throw failure(found.content === null ? 'ENOENT' : 'ENOTDIR', path)
    }
    throw failure('ENOENT', path)
  }

  private file(path: string): Row & { content: number } {
    const row = this.entry(path)
    if (row.content === null) throw failure('EISDIR', path)
    return { ...row, content: row.content }
  }

  private parentOf(path: string): void {
    const parent = split(path)[0]
    if (this.entry(parent).content !== null) throw failure('ENOTDIR', path)
  }

  private children(path: string): Row[] {
    return this.rows<Row>('SELECT * FROM entry WHERE folder = ? ORDER BY name', path)
  }

  /** Everything below `path`, at any depth: its folders sort from `path/` up to `path0`, the character after the slash. */
  private below(path: string): Row[] {
    return this.rows<Row>('SELECT * FROM entry WHERE folder = ? OR (folder >= ? AND folder < ?)', path, `${path}/`, `${path}0`)
  }

  private remove(path: string, row: Row): void {
    this.sql.exec('DELETE FROM entry WHERE folder = ? AND name = ?', ...split(path))
    if (row.content !== null) this.drop(row.content)
  }

  private drop(content: number): void {
    if (this.readers.has(content)) this.unowned.add(content)
    else this.sql.exec('DELETE FROM content WHERE id = ?', content)
  }

  /** Puts content at `path` in place of a file there. */
  private place(path: string, content: number, size: number, mode?: number, sha: string | null = null): void {
    const old = this.find(path)
    if (old && old.content === null) throw failure('EISDIR', path)
    this.parentOf(path)
    this.sql.exec('INSERT OR REPLACE INTO entry (folder, name, content, size, mode, mtime, sha) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ...split(path), content, size, mode ?? old?.mode ?? 0o100644, Date.now(), sha)
    if (old && old.content !== null) this.drop(old.content)
  }

  /** Takes bytes piece by piece, and answers the new content once they ended. */
  private receive(): { add(bytes: Uint8Array): void; end(): { content: number; size: number }; cancel(): void } {
    const content = this.nextContent++
    let part = 0, size = 0, held = 0
    let pieces: Uint8Array[] = []
    const store = () => {
      const bytes = pieces.length === 1 ? pieces[0] : new Uint8Array(Buffer.concat(pieces, held))
      this.sql.exec('INSERT INTO content (id, part, bytes) VALUES (?, ?, ?)', content, part++, exactBuffer(bytes))
      pieces = []
      held = 0
    }
    return {
      add: bytes => {
        size += bytes.length
        for (let at = 0; at < bytes.length;) {
          const piece = bytes.subarray(at, at + CHUNK_BYTES - held)
          pieces.push(piece)
          held += piece.length
          at += piece.length
          if (held === CHUNK_BYTES) store()
        }
      },
      end: () => { if (held) store(); return { content, size } },
      cancel: () => { this.drop(content) },
    }
  }

  private part(content: number, part: number): Uint8Array | null {
    const row = this.rows<{ bytes: ArrayBuffer }>('SELECT bytes FROM content WHERE id = ? AND part = ?', content, part)[0]
    return row ? new Uint8Array(row.bytes) : null
  }

  /** Keeps content for a reader until the answered function is called. */
  private hold(content: number): () => void {
    this.readers.set(content, (this.readers.get(content) ?? 0) + 1)
    let held = true
    return () => {
      if (!held) return
      held = false
      const left = this.readers.get(content)! - 1
      if (left) { this.readers.set(content, left); return }
      this.readers.delete(content)
      if (this.unowned.delete(content)) this.sql.exec('DELETE FROM content WHERE id = ?', content)
    }
  }

  // --- files listed before their bytes are here ---

  private listing(): OnDemandFiles {
    const attempts = () => this.rows<{ attempts: number }>('SELECT attempts FROM download')[0]?.attempts ?? 0
    return {
      maxEntries: this.bounds.maxEntries,
      defers: bytes => bytes > this.bounds.downloadBytes || attempts() > 1,
      downloading: async run => {
        const made = attempts() + 1
        this.sql.exec('DELETE FROM download')
        this.sql.exec('INSERT INTO download (attempts) VALUES (?)', made)
        // Reached by every end but one: the isolate running out of memory or time under the download.
        try { return await run() } finally { this.sql.exec('DELETE FROM download') }
      },
      list: (folder, files) => {
        const made = new Set<string>()
        for (const [name, file] of Object.entries(files)) {
          const path = join(folder, name)
          const parent = split(path)[0]
          if (!made.has(parent)) { this.makeFolder(parent); made.add(parent) }
          this.placeListed(path, file)
        }
        this.sql.exec('DELETE FROM download')
      },
      sha: path => this.find(path)?.sha ?? null,
      arrived: async path => { if ((this.find(path)?.content ?? 0) < 0) (await this.opened(path)).release() },
      fetch: () => Promise.reject(new Error('Nothing fetches files for this disk')),
    }
  }

  private placeListed(path: string, file: GithubFile): void {
    if (file.size === undefined) throw new VolumeError(`GitHub gave no size for ${path.slice(this.folder.length + 1)}.`, 503)
    this.place(path, this.nextListed--, file.size, parseInt(file.mode, 8), file.sha)
  }

  /** The file at `path` with its bytes here, kept for the caller until it calls `release`. */
  private async opened(path: string): Promise<{ content: number; size: number; release: () => void }> {
    for (;;) {
      const { content, size, sha } = this.file(path)
      if (content > 0) return { content, size, release: this.hold(content) }
      let arriving = this.arriving.get(content)
      if (!arriving) {
        arriving = this.arrive(content, sha!, size).finally(() => this.arriving.delete(content))
        this.arriving.set(content, arriving)
      }
      // Looked up again after it: the path can name another file by then, or none.
      await arriving
    }
  }

  private async arrive(listed: number, sha: string, size: number): Promise<void> {
    const reader = (await this.onDemand.fetch(sha)).getReader()
    const receiving = this.receive()
    try {
      const hash = createHash('sha1').update(`blob ${size}\0`)
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        hash.update(chunk.value)
        receiving.add(chunk.value)
      }
      const received = receiving.end()
      if (received.size !== size || hash.digest('hex') !== sha) throw new VolumeError('GitHub blob content did not match its SHA.', 503)
      this.sql.exec('UPDATE entry SET content = ?, sha = NULL WHERE content = ?', received.content, listed)
      // Replaced or deleted while its bytes were on their way.
      if (!this.rows('SELECT 1 AS found FROM entry WHERE content = ?', received.content).length) this.drop(received.content)
    } catch (error) {
      receiving.cancel()
      await reader.cancel().catch(() => {})
      throw error
    }
  }

  // --- the filesystem calls ---

  private calls(): DiskFs {
    const stat = (row: Row): DiskStat => ({ size: row.size, mode: row.mode, mtimeMs: row.mtime, isDirectory: () => row.content === null, isSymbolicLink: () => false })
    const mkdir = (path: string, recursive: boolean): void => {
      const found = this.find(path)
      if (found) {
        if (recursive && found.content === null) return
        throw failure('EEXIST', path)
      }
      if (recursive) mkdirParent(path)
      this.parentOf(path)
      this.sql.exec('INSERT INTO entry (folder, name, content, size, mode, mtime) VALUES (?, ?, NULL, 0, ?, ?)', ...split(path), 0o40755, Date.now())
    }
    const mkdirParent = (path: string): void => {
      const parent = split(path)[0]
      if (this.find(parent)?.content != null) throw failure('ENOTDIR', path)
      mkdir(parent, true)
    }
    const stats = async (path: string) => stat(this.entry(path))
    const readdir = async (path: string, options?: { recursive: true; withFileTypes: true }) => {
      if (this.entry(path).content !== null) throw failure('ENOTDIR', path)
      if (!options) return this.children(path).map(row => row.name)
      return this.below(path).map((row): DiskEntry => ({ name: row.name, parentPath: row.folder, isDirectory: () => row.content === null }))
    }
    return {
      stat: stats,
      lstat: stats,
      readdir: readdir as DiskFs['readdir'],
      realpath: async path => { this.entry(path); return path },
      mkdir: async (path, options) => { mkdir(path, options?.recursive ?? false) },
      readFile: async path => {
        const { content, release } = await this.opened(path)
        try {
          return Buffer.concat(this.rows<{ bytes: ArrayBuffer }>('SELECT bytes FROM content WHERE id = ? ORDER BY part', content).map(row => new Uint8Array(row.bytes)))
        } finally { release() }
      },
      writeFile: async (path, data, options) => {
        const receiving = this.receive()
        try {
          receiving.add(typeof data === 'string' ? Buffer.from(data) : data)
          const { content, size } = receiving.end()
          this.place(path, content, size, options?.mode)
        } catch (error) { receiving.cancel(); throw error }
      },
      rm: async (path, options) => {
        const row = this.find(path)
        if (!row) { if (options?.force) return; throw failure('ENOENT', path) }
        if (row.content === null && !options?.recursive) throw failure('EISDIR', path)
        if (row.content === null) {
          for (const child of this.below(path)) if (child.content !== null) this.drop(child.content)
          this.sql.exec('DELETE FROM entry WHERE folder = ? OR (folder >= ? AND folder < ?)', path, `${path}/`, `${path}0`)
        }
        this.remove(path, row)
      },
      unlink: async path => { this.remove(path, this.file(path)) },
      rmdir: async path => {
        const row = this.entry(path)
        if (row.content !== null) throw failure('ENOTDIR', path)
        if (this.children(path).length) throw failure('ENOTEMPTY', path)
        this.remove(path, row)
      },
      rename: async (from, to) => {
        const row = this.entry(from)
        this.parentOf(to)
        if (from === to) return
        if (row.content === null && to.startsWith(`${from}/`)) throw failure('EINVAL', to)
        const old = this.find(to)
        if (old) {
          if (old.content === null && row.content !== null) throw failure('EISDIR', to)
          if (old.content !== null && row.content === null) throw failure('ENOTDIR', to)
          if (old.content === null && this.children(to).length) throw failure('ENOTEMPTY', to)
          this.remove(to, old)
        }
        this.sql.exec('UPDATE entry SET folder = ?, name = ? WHERE folder = ? AND name = ?', ...split(to), ...split(from))
        if (row.content === null) {
          // Named by the rows' own columns: what follows `from` in each folder below it goes after `to`.
          this.sql.exec('UPDATE entry SET folder = ? || substr(folder, ?) WHERE folder = ? OR (folder >= ? AND folder < ?)',
            to, [...from].length + 1, from, `${from}/`, `${from}0`)
        }
      },
    }
  }

  async writeText(path: string, content: string): Promise<void> {
    await this.fs.writeFile(path, content)
  }

  async *content(path: string): AsyncGenerator<Uint8Array> {
    const { content, release } = await this.opened(path)
    try {
      for (let part = 0, bytes = this.part(content, part); bytes; bytes = this.part(content, ++part)) yield bytes
    } finally { release() }
  }

  /** The archive's files, straight into rows: as tar's own extract, for the options the sync gives it. */
  readonly extract: GithubDisk['extract'] = (input, { cwd, strip = 0, filter }) => gunzipTo(input, async chunks => {
    const archive = { [Symbol.asyncIterator]: () => ({ next: () => chunks.next() }) }
    for await (const entry of entries(archive, { strict: true, filter })) {
      const parts = entry.path.split('/').slice(strip).filter(Boolean)
      if (entry.type !== 'File' || !parts.length || parts.some(part => part === '.' || part === '..')) continue
      const target = join(String(cwd), parts.join('/'))
      const receiving = this.receive()
      try {
        for await (const bytes of entry.body) receiving.add(bytes)
        const { content, size } = receiving.end()
        this.makeFolder(split(target)[0])
        this.place(target, content, size, entry.mode)
      } catch (error) { receiving.cancel(); throw error }
    }
    while (!(await chunks.next()).done) {
      // Read on past the archive's end marker: a cut-off download fails at the end of its compressed bytes.
    }
  })

  private makeFolder(path: string): void {
    if (this.find(path)?.content === null) return
    this.makeFolder(split(path)[0])
    if (this.find(path)) throw failure('EEXIST', path)
    this.sql.exec('INSERT INTO entry (folder, name, content, size, mode, mtime) VALUES (?, ?, NULL, 0, ?, ?)', ...split(path), 0o40755, Date.now())
  }

  volume(id: string, name: string, path: string): BaseMountableVolume<{ path: string }> {
    return new ObjectCopyVolume(id, name, { path }, this)
  }

  // --- for the volume ---

  async open(path: string): Promise<VolumeFile> {
    const { content, size, release } = await this.opened(path)
    return {
      size,
      stream: range => {
        let at = range?.start ?? 0
        const end = Math.min(range?.end ?? size - 1, size - 1)
        return new ReadableStream<Uint8Array>({
          // Only a byte stream crosses to another isolate.
          type: 'bytes',
          pull: controller => {
            if (at > end) { release(); controller.close(); return }
            const bytes = this.part(content, Math.floor(at / CHUNK_BYTES))
            if (!bytes) { release(); controller.error(failure('EIO', path)); return }
            const from = at % CHUNK_BYTES
            const piece = bytes.slice(from, Math.min(bytes.length, from + end - at + 1))
            at += piece.length
            controller.enqueue(piece)
          },
          cancel: release,
        }, { highWaterMark: 0 })
      },
      close: async () => release(),
    }
  }

  entries(path: string): VolumeEntry[] {
    return this.children(path).map(row => ({ name: row.name, kind: row.content === null ? 'directory' : 'file', size: row.size, mtimeMs: row.mtime }))
  }

  async receiveFile(path: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const receiving = this.receive()
    const reader = body.getReader()
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) receiving.add(chunk.value)
      const { content, size } = receiving.end()
      this.place(path, content, size)
    } catch (error) {
      receiving.cancel()
      await reader.cancel().catch(() => {})
      throw error
    }
  }
}

/** The copy as the drive's files: what LocalMountableVolume is for a folder of this machine. */
class ObjectCopyVolume extends BaseMountableVolume<{ path: string }> {
  readonly type = 'local'
  readonly cacheMode = 'local'

  constructor(id: string, name: string, config: { path: string }, private readonly disk: GithubObjectDisk) { super(id, name, config) }

  private at(path: string): string { return path ? join(this.config.path, path) : this.config.path }

  private changing(path: string): string {
    if (!path) throw new WorkspaceFileError('invalid-path', 'The volume root cannot be made, replaced, removed or moved')
    return this.at(path)
  }

  async stat(path: string): Promise<VolumeEntry> {
    const stat = await this.disk.fs.stat(this.at(path)).catch(fromFsError)
    return entryOf(path ? split(this.at(path))[1] : '', stat)
  }

  async list(path: string): Promise<VolumeEntry[]> {
    const folder = this.at(path)
    if (!(await this.disk.fs.stat(folder).catch(fromFsError)).isDirectory()) throw new WorkspaceFileError('not-a-directory')
    return this.disk.entries(folder)
  }

  async read(path: string): Promise<VolumeFile> {
    try { return await this.disk.open(this.at(path)) } catch (error) { return fromFsError(error) }
  }

  async write(path: string, body: ReadableStream<Uint8Array>): Promise<void> {
    try {
      const target = this.changing(path)
      if (!(await this.disk.fs.stat(split(target)[0])).isDirectory()) throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
      if ((await this.disk.fs.stat(target).catch(() => null))?.isDirectory()) throw new WorkspaceFileError('not-a-file')
      await this.disk.receiveFile(target, body)
    } catch (error) {
      await body.cancel().catch(() => {})
      fromFsError(error)
    }
  }

  async delete(path: string): Promise<void> {
    const target = this.changing(path)
    const stat = await this.disk.fs.stat(target).catch(fromFsError)
    await (stat.isDirectory() ? this.disk.fs.rmdir(target) : this.disk.fs.unlink(target)).catch(fromFsError)
  }

  async mkdir(path: string): Promise<void> {
    await this.disk.fs.mkdir(this.changing(path)).catch(fromFsError)
  }

  async move(from: string, to: string): Promise<void> {
    const source = this.changing(from), target = this.changing(to)
    await this.disk.fs.stat(source).catch(fromFsError)
    if (!(await this.disk.fs.stat(split(target)[0]).catch(() => null))?.isDirectory()) {
      throw new WorkspaceFileError('not-a-directory', 'The destination folder does not exist')
    }
    await this.disk.fs.rename(source, target).catch((error: unknown) => {
      const code = errorCode(error)
      if (code === 'EINVAL') throw new WorkspaceFileError('invalid-path')
      if (code === 'EISDIR' || code === 'ENOTDIR') throw new WorkspaceFileError('already-exists')
      fromFsError(error)
    })
  }
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code

function entryOf(name: string, stat: Pick<DiskStat, 'size' | 'mtimeMs' | 'isDirectory'>): VolumeEntry {
  return { name, kind: stat.isDirectory() ? 'directory' : 'file', size: stat.size, mtimeMs: stat.mtimeMs }
}

/** The bytes as a buffer that holds nothing else, as a binding takes them. Copied by constructor: a Buffer's own `slice` shares its memory. */
function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer as ArrayBuffer : new Uint8Array(bytes).buffer
}

/** Each record is a row, so a read that records one version writes one row, however many files the mount has read. */
function recordsIn(sql: SqlStorage): MountRecords {
  class SavedRecords<T> extends Map<string, T> {
    private saving = false
    constructor(private readonly kind: string, private readonly mount: string, saved: Iterable<[string, T]> = []) {
      super()
      for (const [path, value] of saved) super.set(path, value)
      this.saving = true
    }
    override set(path: string, value: T): this {
      if (this.saving) sql.exec('INSERT OR REPLACE INTO record (kind, mount, path, value) VALUES (?, ?, ?, ?)', this.kind, this.mount, path, JSON.stringify(value))
      return super.set(path, value)
    }
    override delete(path: string): boolean {
      if (this.has(path)) sql.exec('DELETE FROM record WHERE kind = ? AND mount = ? AND path = ?', this.kind, this.mount, path)
      return super.delete(path)
    }
    override clear(): void {
      sql.exec('DELETE FROM record WHERE kind = ? AND mount = ?', this.kind, this.mount)
      super.clear()
    }
  }
  return {
    open: <T>(kind: string, mount: string) => new SavedRecords<T>(kind, mount),
    load: <T>(kind: string) => {
      const saved = new Map<string, [string, T][]>()
      for (const { mount, path, value } of sql.exec<{ mount: string; path: string; value: string }>('SELECT mount, path, value FROM record WHERE kind = ?', kind).toArray()) {
        if (!saved.has(mount)) saved.set(mount, [])
        saved.get(mount)!.push([path, JSON.parse(value) as T])
      }
      return new Map([...saved].map(([mount, records]) => [mount, new SavedRecords<T>(kind, mount, records)]))
    },
  }
}
