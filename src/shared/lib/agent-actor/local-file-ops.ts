/**
 * Workspace file operations for an agent whose workspace is a directory on
 * this machine.
 *
 * A workspace path is resolved against the root and refused when it leaves
 * it (`..`, an absolute path). That check is on the path as text, and the
 * agent owns this directory: from inside its container it can plant a link
 * that leads anywhere on this machine. So every read also checks where the
 * path really leads. A link that stays inside the workspace is followed; one
 * that leaves it is never read: absent to `getDoc`, `stat` and `list`, whose
 * callers already handle a missing file, and `outside-workspace` to `read`,
 * `open` and `readSized`, whose callers asked for one file and are told no.
 * File contents are read from the opened file, after the opened file itself
 * is checked, because the agent runs while the host reads and can swap a file
 * for a link between a check of the path and a read of it.
 *
 * Cross-agent transfers opt into `confined` writes and deletes, which
 * validate canonical paths and opened file handles.
 *
 * Writes go through the same temp-file, fsync, rename core as every other
 * atomic write in the app: a crash never leaves a torn or empty file, a
 * reader (the container included) never sees a half-written one, and an
 * existing file keeps its mode and owner unless a mode is asked for. A
 * document (`putDoc`) is flushed to disk before the write returns; bulk
 * content (`write`: uploads, imports) is renamed into place whole but not
 * flushed, as it never was, because a flush per file is what makes a
 * thousand-file import slow.
 */
import * as fs from 'fs'
import * as path from 'path'
import { Readable } from 'stream'
import { isPathWithinDir } from '@shared/lib/utils/path-safety'
import { writeFileAtomicStream } from '@shared/lib/utils/file-storage'
import type { ByteRange, FileEntry, FileStat, OpenFile, StoreFileOps, WriteOptions } from './types'
import { readSized } from './read-sized'
import { WorkspaceFileError, normalizeWorkspacePath } from './workspace-path'

export interface LocalFileOpsDeps {
  getAgentWorkspaceDir: (slug: string) => string
}

export function createLocalFileOps(slug: string, deps: LocalFileOpsDeps): StoreFileOps {
  // Read at call time: tests and embedded deployments change the data dir in-process.
  return new LocalFileOps(() => deps.getAgentWorkspaceDir(slug))
}

type ErrnoLike = { code?: string }

export function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as ErrnoLike).code : undefined
}

/** Translate a filesystem error into the contract's error, or rethrow it. */
export function fromFsError(error: unknown): never {
  switch (errnoCode(error)) {
    // A link that loops (ELOOP) resolves to nothing trustworthy: the same as nothing there.
    case 'ENOENT':
    case 'ENOTDIR':
    case 'ELOOP':
      throw new WorkspaceFileError('not-found')
    case 'EEXIST':
      throw new WorkspaceFileError('already-exists')
    case 'ENOTEMPTY':
      throw new WorkspaceFileError('not-empty')
    case 'EISDIR':
      throw new WorkspaceFileError('not-a-file')
    case 'ENAMETOOLONG':
      throw new WorkspaceFileError('invalid-path')
    case 'EACCES':
    case 'EPERM':
      throw new WorkspaceFileError('not-accessible')
    default:
      throw error
  }
}

/** A write's filesystem error: a file where a parent directory should be is `not-a-directory`; the rest as for reads. */
function fromWriteError(error: unknown): never {
  if (errnoCode(error) === 'ENOTDIR') throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
  return fromFsError(error)
}

/**
 * Copy a file onto `to`, replacing whatever is there rather than writing
 * through it. A plain copy follows a link at the destination, and the agent
 * can plant one in the workspace from inside the container, so the copy
 * would land on the file the link points at. The exclusive create refuses
 * any existing entry, link or file; that entry is removed and the create
 * tried once more, so a link planted in between is refused, not followed.
 * In the common case, a fresh destination, this is the one copy it was.
 */
async function copyFileReplacing(from: string, to: string): Promise<void> {
  const exclusive = fs.constants.COPYFILE_EXCL
  try {
    await fs.promises.copyFile(from, to, exclusive)
  } catch (error) {
    if (errnoCode(error) !== 'EEXIST') throw error
    await fs.promises.unlink(to)
    await fs.promises.copyFile(from, to, exclusive)
  }
}

/** True for the errors that mean "nothing is there": absent, a file in a directory's place, a link loop. */
function isAbsence(error: unknown): boolean {
  const code = errnoCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(p)
  } catch (error) {
    if (isAbsence(error)) return null
    return fromFsError(error)
  }
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(p)
  } catch (error) {
    if (isAbsence(error)) return null
    return fromFsError(error)
  }
}

/**
 * A mode the caller asks for is applied whatever the file had before: the
 * rename transfers ownership to this process, and a preserved restrictive
 * mode would leave a file another uid (the container) can no longer read.
 * With no mode asked for, an existing file keeps its mode and owner.
 */
function atomicWriteOptions(options?: WriteOptions): { mode: number; forceMode: true } | undefined {
  return options?.mode === undefined ? undefined : { mode: options.mode, forceMode: true }
}

/** A host-relative path in workspace spelling: posix separators, `''` for the root. */
function toWorkspacePath(relative: string): string {
  return relative.split(path.sep).join('/')
}

/** The same bytes as a Buffer, without copying them. */
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** The permission bits of a stat, the part a caller may keep or carry. */
function modeBits(stat: fs.Stats): number {
  return stat.mode & 0o777
}

/**
 * Appends in flight, by host path. The filesystem writes a large buffer in
 * several calls, so two appends to the same file at once would interleave
 * their bytes; an append waits for the one before it. Module level, not per
 * instance: every `LocalFileOps` over the same workspace shares the file.
 */
const appendsInFlight = new Map<string, Promise<void>>()

async function appendSerialized(abs: string, write: () => Promise<void>): Promise<void> {
  const previous = appendsInFlight.get(abs) ?? Promise.resolve()
  const run = previous.then(write, write)
  appendsInFlight.set(abs, run)
  try {
    await run
  } finally {
    if (appendsInFlight.get(abs) === run) appendsInFlight.delete(abs)
  }
}

/**
 * A file handle for reads at byte offsets. Each call is the one filesystem
 * call it names: `size` a stat of the handle, `readAt` positional reads until
 * the buffer is full or the file ends (a network filesystem may fill it in
 * several), `stream` a read stream over the handle, which closes the handle
 * when it ends or is destroyed. `close` after that is a no-op, as the
 * handle's own is.
 */
class LocalOpenFile implements OpenFile {
  constructor(private readonly handle: fs.promises.FileHandle) {}

  async size(): Promise<number> {
    const stat = await this.handle.stat().catch(fromFsError)
    if (stat.isDirectory()) throw new WorkspaceFileError('not-a-file')
    return stat.size
  }

  async readAt(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const buffer = Buffer.allocUnsafe(length)
    let filled = 0
    while (filled < length) {
      signal?.throwIfAborted()
      const { bytesRead } = await this.handle
        .read(buffer, filled, length - filled, offset + filled)
        .catch(fromFsError)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return buffer.subarray(0, filled)
  }

  stream(range?: { start: number; end?: number }, options?: { chunkBytes?: number }): ReadableStream<Uint8Array> {
    // The read stream's high-water mark is the size of each `read` it issues
    // (or what is left of the range). Node treats an undefined start, end or
    // highWaterMark as absent, so the optionals pass straight through — but a
    // hint of 0 would make every read ask for 0 bytes, which fs reports as
    // EOF (an empty stream, no error), and a fraction is rejected outright;
    // the hint is a size, so it is rounded up to a whole byte at least.
    const chunkBytes = options?.chunkBytes
    const source = this.handle.createReadStream({
      start: range?.start,
      end: range?.end,
      highWaterMark: chunkBytes === undefined ? undefined : Math.max(1, Math.ceil(chunkBytes)),
    })
    return Readable.toWeb(source) as ReadableStream<Uint8Array>
  }

  close(): Promise<void> {
    return this.handle.close()
  }
}

/**
 * How a file is opened to read: a link at the file's own name is refused, not
 * followed, and a named pipe the agent left at the path does not hang the
 * open. Read at the call, not when this module loads.
 */
function readWithoutFollowing(): number {
  return fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
}

/** Create the directories a path is written under. A file in the way is `not-a-directory`. */
async function ensureDirectory(dir: string): Promise<void> {
  try {
    await fs.promises.mkdir(dir, { recursive: true })
  } catch (error) {
    if (errnoCode(error) === 'EEXIST' || errnoCode(error) === 'ENOTDIR') {
      throw new WorkspaceFileError('not-a-directory', 'A file is in the way')
    }
    return fromFsError(error)
  }
}

/** A filesystem write's options: the shared ones and the hooks only a host path has. */
export interface LocalWriteOptions extends WriteOptions {
  /** A lock held around the final publish and a failed write's cleanup, not while content is written. It also turns on the check that the staged file is still this write's. */
  lock?: (fn: () => Promise<void>) => Promise<void>
  /** Called under `lock` just before the destination is published; throwing refuses it. */
  beforePublish?: (destination: string) => Promise<void>
}

export class LocalFileOps implements StoreFileOps {
  /** The root's real location, kept for every real-location check: the same string for the life of the workspace. */
  private realRootCache: { root: string; real: string } | null = null

  constructor(private readonly rootDir: () => string) {}

  /** Resolve a workspace path lexically and check it stays under the root. */
  private absolute(workspacePath: string): { rel: string; abs: string; root: string } {
    const rel = normalizeWorkspacePath(workspacePath)
    const root = path.resolve(this.rootDir())
    const abs = rel === '' ? root : path.resolve(root, ...rel.split('/'))
    if (!isPathWithinDir(root, abs)) throw new WorkspaceFileError('outside-workspace')
    return { rel, abs, root }
  }

  /** A path to write at: any workspace path but the root. */
  private forWrite(workspacePath: string): { rel: string; abs: string } {
    const { rel, abs } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root is not a file')
    return { rel, abs }
  }

  /** Canonical destination parents are checked before creating each child. */
  private async confinedDestination(workspacePath: string, existingParent = false, exactRoot = false): Promise<{ rel: string; abs: string; root: string }> {
    const { rel, root } = this.absolute(workspacePath)
    if (!rel) throw new WorkspaceFileError('invalid-path')
    const canonicalRoot = await fs.promises.realpath(root).catch(fromFsError)
    if (exactRoot && canonicalRoot !== root) throw new WorkspaceFileError('not-found')
    let parent = canonicalRoot
    for (const segment of path.posix.dirname(rel).split('/').filter((part) => part !== '.')) {
      const candidate = path.join(parent, segment)
      if (!existingParent) await fs.promises.mkdir(candidate).catch((error) => { if (errnoCode(error) !== 'EEXIST') throw error })
      parent = await fs.promises.realpath(candidate).catch(fromFsError)
      if (!isPathWithinDir(canonicalRoot, parent)) throw new WorkspaceFileError('outside-workspace')
    }
    return { rel, abs: path.join(parent, path.posix.basename(rel)), root: canonicalRoot }
  }

  private async assertConfinedHandle(handle: fs.promises.FileHandle, location: string, root: string): Promise<void> {
    // Linux proves the opened inode's location. Other supported hosts additionally
    // compare the open inode with the canonical pathname before any bytes are read.
    const opened = await fs.promises.realpath(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : location)
    if (!isPathWithinDir(root, opened) || opened === root) throw new WorkspaceFileError('outside-workspace')
    const stats = await handle.stat()
    if (!stats.isFile()) throw new WorkspaceFileError('not-a-file')
    if (process.platform !== 'linux') {
      const current = await fs.promises.stat(opened)
      if (stats.ino !== current.ino || stats.dev !== current.dev) throw new WorkspaceFileError('outside-workspace')
    }
  }

  /**
   * Run a write, creating the target's parent directories only when the
   * write finds them missing: the common case, the parent in place, costs
   * the write alone, as the plain writes did. The attempt must not have
   * consumed its source when it fails to open the target, which the atomic
   * writer and a rename guarantee.
   */
  private async writing<T>(abs: string, attempt: () => Promise<T>): Promise<T> {
    try {
      return await attempt()
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error
      await ensureDirectory(path.dirname(abs))
      return attempt()
    }
  }

  /** The root's real location, resolved once per root path; null while the root does not exist. */
  private async realRoot(root: string, refresh = false): Promise<string | null> {
    if (!refresh && this.realRootCache?.root === root) return this.realRootCache.real
    const real = await realpathOrNull(root)
    this.realRootCache = real ? { root, real } : null
    return real
  }

  async resolve(workspacePath: string): Promise<string | null> {
    const { abs, root } = this.absolute(workspacePath)
    const cachedRoot = await this.realRoot(root)
    if (!cachedRoot) return null
    // An absent path still leads somewhere: through its nearest existing
    // ancestor. A link swapped in for a directory (the agent's transcripts
    // directory, say) escapes for every name below it, present or not, so
    // the ancestor is what is checked when the path itself is not there.
    let existing = abs
    let real = await realpathOrNull(existing)
    while (!real) {
      const parent = path.dirname(existing)
      if (parent === existing) return null
      existing = parent
      if (!isPathWithinDir(root, existing)) return null
      real = await realpathOrNull(existing)
    }
    // A miss re-resolves the root once, so a root replaced underneath the
    // cache is not mistaken for an escape; a miss against the fresh root is one.
    let realRoot = cachedRoot
    if (!isPathWithinDir(realRoot, real)) {
      const fresh = await this.realRoot(root, true)
      if (!fresh || !isPathWithinDir(fresh, real)) throw new WorkspaceFileError('outside-workspace')
      realRoot = fresh
    }
    if (existing !== abs) return null
    return toWorkspacePath(path.relative(realRoot, real))
  }

  /**
   * Copy a file from this machine into the workspace in one filesystem copy,
   * keeping its mode. Not part of `StoreFileOps`: the source is a host path, which
   * only a workspace on this machine can reach directly. A bulk import (a
   * folder upload, a skillset install, a template checkout) uses it instead
   * of streaming each file through `write`; the caller creates the
   * directories, as the plain copy it replaces did once per directory rather
   * than once per file.
   */
  async copyHostFile(hostPath: string, workspacePath: string): Promise<void> {
    const { rel, abs } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root is not a file')
    await copyFileReplacing(hostPath, abs).catch(fromWriteError)
  }

  /**
   * Where a workspace path really is, links followed: null when nothing is
   * there, `outside-workspace` when it leads out of the workspace. `real` has
   * no link left in it, so a call on it follows one only if the agent swapped
   * one in since.
   */
  private async realLocation(workspacePath: string): Promise<{ rel: string; real: string; realRoot: string } | null> {
    const { rel, abs, root } = this.absolute(workspacePath)
    const cachedRoot = await this.realRoot(root)
    if (!cachedRoot) return null
    const real = await realpathOrNull(abs)
    if (!real) return null
    if (isPathWithinDir(cachedRoot, real)) return { rel, real, realRoot: cachedRoot }
    // A miss re-resolves the root once, so a root replaced underneath the
    // cache is not mistaken for an escape; a miss against the fresh root is one.
    const fresh = await this.realRoot(root, true)
    if (!fresh || !isPathWithinDir(fresh, real)) throw new WorkspaceFileError('outside-workspace')
    return { rel, real, realRoot: fresh }
  }

  /** `realLocation` for the reads that answer "nothing there" for a path that leads out of the workspace. */
  private async realLocationOrAbsent(workspacePath: string): Promise<{ rel: string; real: string; realRoot: string } | null> {
    try {
      return await this.realLocation(workspacePath)
    } catch (error) {
      if (error instanceof WorkspaceFileError && error.code === 'outside-workspace') return null
      throw error
    }
  }

  /** The root's real location when `real` is inside it; `outside-workspace` when it is not. A miss re-resolves the root once, so a root replaced underneath the cache is not mistaken for an escape. */
  private async rootContaining(root: string, real: string): Promise<string> {
    const cached = await this.realRoot(root)
    if (cached && isPathWithinDir(cached, real)) return cached
    const fresh = await this.realRoot(root, true)
    if (!fresh || !isPathWithinDir(fresh, real)) throw new WorkspaceFileError('outside-workspace')
    return fresh
  }

  /**
   * Open a file for reading, proven to be inside the workspace. Every read of
   * file contents goes through here and reads from the handle it returns,
   * never from the path again, so a link the agent swaps in afterwards
   * changes nothing.
   *
   * Linux can say where an opened file is, so there the open comes first and
   * that one answer is the whole proof: two filesystem calls, which matters
   * on network storage where each is a round trip. Nothing is read from a
   * file that turns out to be elsewhere; it is closed. The open refuses a
   * link at the file's own name, and such a path takes the slower way below,
   * which is also every other platform's: look up where the path leads, open
   * that, then check the opened file against it.
   *
   * What was opened may be a directory: each reader refuses one at its first
   * use of the handle, as a read of a path does.
   */
  private async openInsideWorkspace(workspacePath: string): Promise<fs.promises.FileHandle> {
    const { rel, abs, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('not-a-file')
    if (process.platform !== 'linux') return this.openWhereThePathLeads(workspacePath)
    let handle: fs.promises.FileHandle
    try {
      handle = await fs.promises.open(abs, readWithoutFollowing())
    } catch (error) {
      if (errnoCode(error) === 'ELOOP') return this.openWhereThePathLeads(workspacePath)
      return fromFsError(error)
    }
    try {
      const opened = await fs.promises.realpath(`/proc/self/fd/${handle.fd}`)
      const realRoot = await this.rootContaining(root, opened)
      // A link inside the workspace that leads back to its root: a directory, not a file.
      if (opened === realRoot) throw new WorkspaceFileError('not-a-file')
      return handle
    } catch (error) {
      await handle.close().catch(() => {})
      // The file was removed between the open and the look at where it is.
      if (isAbsence(error)) throw new WorkspaceFileError('not-found')
      throw error
    }
  }

  /** The open for a path with a link at the file's own name, and for platforms that cannot say where an opened file is. */
  private async openWhereThePathLeads(workspacePath: string): Promise<fs.promises.FileHandle> {
    const location = await this.realLocation(workspacePath)
    if (!location) throw new WorkspaceFileError('not-found')
    // The root itself, by name or through a link inside the workspace that leads back to it: a directory.
    if (location.real === location.realRoot) throw new WorkspaceFileError('not-a-file')
    const handle = await fs.promises.open(location.real, readWithoutFollowing()).catch(fromFsError)
    try {
      await this.assertConfinedHandle(handle, location.real, location.realRoot)
      return handle
    } catch (error) {
      await handle.close().catch(() => {})
      // The file was there a moment ago and is gone, or is a link, now.
      if (isAbsence(error)) throw new WorkspaceFileError('not-found')
      throw error
    }
  }

  async list(dir: string): Promise<FileEntry[]> {
    const { rel } = this.absolute(dir)
    // A directory that leads out of the workspace is not listed. Checked by
    // path, like `stat`: a link swapped in after the check is listed, names only.
    const location = await this.realLocationOrAbsent(dir)
    // The root exists by definition; it is empty until the first write.
    if (!location && rel === '') return []
    if (!location) throw new WorkspaceFileError('not-found')
    let dirents: fs.Dirent[]
    try {
      dirents = await fs.promises.readdir(location.real, { withFileTypes: true })
    } catch (error) {
      if (rel === '' && isAbsence(error)) return []
      if (errnoCode(error) === 'ENOTDIR') throw new WorkspaceFileError('not-a-directory')
      return fromFsError(error)
    }
    return dirents
      .filter((entry) => !entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile()))
      .map((entry) => ({
        name: entry.name,
        path: rel === '' ? entry.name : `${rel}/${entry.name}`,
        kind: entry.isDirectory() ? ('directory' as const) : ('file' as const),
      }))
  }

  async stat(workspacePath: string): Promise<FileStat | null> {
    const { rel } = this.absolute(workspacePath)
    const location = await this.realLocationOrAbsent(workspacePath)
    // Checked by path, not by an opened file: a link swapped in after the
    // check is followed, and what that tells is a size and a time, no content.
    const stat = location ? await statOrNull(location.real) : null
    if (!stat) return rel === '' ? { kind: 'directory', size: 0, mtimeMs: 0 } : null
    const mode = modeBits(stat)
    const birthtimeMs = stat.birthtimeMs
    if (stat.isDirectory()) return { kind: 'directory', size: stat.size, mtimeMs: stat.mtimeMs, mode, birthtimeMs }
    if (stat.isFile()) return { kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs, mode, birthtimeMs }
    return null
  }

  /** `confined` is accepted for the callers that pass it and changes nothing: every open is confined. */
  async open(workspacePath: string, _options?: { confined?: boolean }): Promise<OpenFile> {
    return new LocalOpenFile(await this.openInsideWorkspace(workspacePath))
  }

  readSized(workspacePath: string, options?: { confined?: boolean; range?: ByteRange }): Promise<{ size: number; stream: ReadableStream<Uint8Array> }> {
    return readSized(this.open(workspacePath, options), options?.range)
  }

  async read(workspacePath: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    const handle = await this.openInsideWorkspace(workspacePath)
    try {
      const stat = await handle.stat().catch(fromFsError)
      if (!stat.isFile()) throw new WorkspaceFileError('not-a-file')
      if (range && (range.start < 0 || range.end < range.start || range.end >= stat.size)) {
        throw new WorkspaceFileError('invalid-path', 'Byte range out of bounds')
      }
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
    // The stream owns the handle from here and closes it when it ends or is cancelled.
    const source = handle.createReadStream(range ? { start: range.start, end: range.end } : undefined)
    return Readable.toWeb(source) as ReadableStream<Uint8Array>
  }

  async getDoc(workspacePath: string): Promise<Uint8Array | null> {
    let handle: fs.promises.FileHandle
    try {
      handle = await this.openInsideWorkspace(workspacePath)
    } catch (error) {
      // Absent, or leading out of the workspace: nothing here for the caller either way.
      if (error instanceof WorkspaceFileError && (error.code === 'not-found' || error.code === 'outside-workspace')) return null
      throw error
    }
    try {
      // The Buffer itself: a copy into a plain Uint8Array would double the
      // memory of every document read.
      return await handle.readFile()
    } catch (error) {
      if (isAbsence(error)) return null
      // A named pipe with nothing to read yet: the open does not wait for it, and neither does this.
      if (errnoCode(error) === 'EAGAIN') throw new WorkspaceFileError('not-a-file')
      return fromFsError(error)
    } finally {
      await handle.close().catch(() => {})
    }
  }

  async putDoc(workspacePath: string, bytes: Uint8Array | string, options?: WriteOptions): Promise<void> {
    if (options?.confined || options?.overwrite === false) {
      await this.write(workspacePath, typeof bytes === 'string' ? Buffer.from(bytes) : bytes, { ...options, flush: true })
      return
    }
    const { abs } = this.forWrite(workspacePath)
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : asBuffer(bytes)
    await this.writing(abs, () => writeFileAtomicStream(abs, [data], atomicWriteOptions(options))).catch(fromWriteError)
  }

  async write(
    workspacePath: string,
    body: ReadableStream<Uint8Array> | Uint8Array,
    options?: LocalWriteOptions,
  ): Promise<{ size: number }> {
    let target: { rel: string; abs: string; root?: string }
    try {
      target = options?.confined ? await this.confinedDestination(workspacePath, options.existingParent, options.exactRoot) : this.forWrite(workspacePath)
    } catch (error) {
      // The caller may already hold the source open; a refused destination
      // must not leave it dangling.
      if (!(body instanceof Uint8Array)) await body.cancel().catch(() => {})
      throw error
    }
    const source = body instanceof Uint8Array
      ? null
      : Readable.fromWeb(body as import('stream/web').ReadableStream<Uint8Array>)
    // The source can fail before the writer reads it: a zip entry that
    // inflates past its declared size is failed by the reader at once, while
    // the writer is still opening its temp file. A stream failing with no
    // listener is fatal to the process; with one, the failure reaches the
    // writer's iteration and rejects the write like any other.
    source?.on('error', () => {})
    const chunks = source ?? [asBuffer(body as Uint8Array)]
    try {
      const attempt = () => writeFileAtomicStream(target.abs, chunks, {
        ...atomicWriteOptions(options),
        fsync: options?.flush === true,
        overwrite: options?.overwrite,
        lock: options?.lock,
        beforePublish: options?.beforePublish,
        validate: async (handle, temporaryPath) => {
          if (target.root) {
            await this.assertConfinedHandle(handle, temporaryPath, target.root)
            const parent = path.dirname(target.abs)
            if (await fs.promises.realpath(parent) !== parent) throw new WorkspaceFileError('outside-workspace')
          }
        },
      })
      if (options?.confined) await attempt()
      else await this.writing(target.abs, attempt)
    } catch (error) {
      // A destination that could not be opened (or written) leaves the
      // source unread; end it, or the file behind it stays open.
      source?.destroy()
      fromWriteError(error)
    }
    const stat = await fs.promises.stat(target.abs).catch(fromFsError)
    return { size: stat.size }
  }

  async delete(workspacePath: string, options?: { recursive?: boolean; confined?: boolean }): Promise<void> {
    const { rel, abs, root } = this.absolute(workspacePath)
    if (rel === '') throw new WorkspaceFileError('invalid-path', 'The workspace root cannot be deleted')
    // lstat, not stat: a link is removed as a link, never followed.
    let stat: fs.Stats
    try {
      stat = await fs.promises.lstat(abs)
    } catch (error) {
      if (isAbsence(error)) return
      return fromFsError(error)
    }
    if (stat.isDirectory() && !options?.recursive) {
      throw new WorkspaceFileError('not-a-file', 'Path is a directory; delete it with recursive')
    }
    let destination = abs
    if (options?.confined) {
      if (stat.isSymbolicLink()) throw new WorkspaceFileError('outside-workspace')
      const canonicalRoot = await fs.promises.realpath(root).catch(fromFsError)
      destination = await fs.promises.realpath(abs).catch(fromFsError)
      if (!isPathWithinDir(canonicalRoot, destination) || destination === canonicalRoot) {
        throw new WorkspaceFileError('outside-workspace')
      }
      const current = await fs.promises.lstat(destination).catch(fromFsError)
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.isSymbolicLink()) {
        throw new WorkspaceFileError('outside-workspace')
      }
    }
    await fs.promises.rm(destination, { recursive: stat.isDirectory(), force: true }).catch(fromFsError)
  }

  async mkdir(workspacePath: string): Promise<void> {
    const { abs } = this.absolute(workspacePath)
    await ensureDirectory(abs)
  }

  async append(workspacePath: string, bytes: Uint8Array | string): Promise<void> {
    const { abs } = this.forWrite(workspacePath)
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : asBuffer(bytes)
    await appendSerialized(abs, () => this.writing(abs, () => fs.promises.appendFile(abs, data))).catch(fromWriteError)
  }
}
