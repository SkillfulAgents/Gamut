import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import * as tar from 'tar'
import { errnoCode } from '@shared/lib/agent-actor/local-file-ops'
import { readJsonFileStrict, writeJsonFileAtomic } from '@shared/lib/utils/file-storage'
import type { BaseMountableVolume } from './base-mountable-volume'
import type { GithubTrees } from './github-client'
import { githubEditsSchema, type GithubEdits, type SyncState } from './github-schema'
import { emptyEdits, fileBlobSha, loadSyncState, loadTrees, saveSyncState, saveTrees, volumeFolder } from './github-sync-state'
import { LocalMountableVolume } from './local-mountable-volume'
import { VolumePreparingError } from './volume-error'

/** One of a drive's two file trees: its copy of the branch, and where a pull stages the files GitHub changed. */
export type GithubTree = 'copy' | 'pull'

/** The copy as the drive's mounts use it. */
export type GithubCopy = Pick<BaseMountableVolume<unknown>, 'list' | 'stat' | 'read' | 'write' | 'delete' | 'mkdir' | 'move'>

/** Whether a store's error says no file is at the path. */
export const missing = (error: unknown) => ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(errnoCode(error) ?? '')

/**
 * Where a GitHub drive keeps what its sync works on: its copy of the branch, the files a pull is
 * staging, the versions a later merge may need, and its sync records. The sync (github-sync.ts)
 * decides what changes and when; a store only keeps it. This machine's disk is the only store
 * that ships. A deployment whose disk does not last installs its own (setGithubSyncStore).
 *
 * A path is relative to its tree, with `/` between its parts, and '' is the tree itself. A call
 * that finds nothing where it needs a file or a folder rejects with Node's error code for it
 * (`ENOENT`, `ENOTDIR`, `EISDIR`, `ENOTEMPTY`, `EEXIST`), as `errnoCode` reads it.
 */
export interface GithubSyncStore {
  loadState(): Promise<SyncState>
  saveState(state: SyncState): Promise<void>
  /** Rejects when the record is there and cannot be read: its unpushed edits must not be taken for none. */
  loadEdits(): Promise<GithubEdits>
  saveEdits(edits: GithubEdits): Promise<void>
  /** Only a cache: unreadable is empty. */
  loadTrees(): Promise<GithubTrees>
  saveTrees(trees: GithubTrees): Promise<void>

  /** Drops what does not outlive the process that made it: a pull's staged files and the kept versions. */
  reset(): Promise<void>
  /**
   * Opens the copy for the drive's mounts. `copied`: a copy is there. `caseInsensitive`: the copy
   * takes two spellings of a name for one file. `live` throws once the drive is removed, and is
   * called before each step that would make something of it again.
   */
  open(live: () => void): Promise<{ copied: boolean; caseInsensitive: boolean }>
  /** The opened copy; before `open`, a VolumePreparingError. */
  readonly copy: GithubCopy
  /** Removes all the drive stored. A failure is logged, never thrown. */
  remove(): Promise<void>

  keepVersion(sha: string, bytes: Buffer): Promise<void>
  /** Null when the version is not kept. */
  version(sha: string): Promise<Buffer | null>
  dropVersion(sha: string): Promise<void>

  read(tree: GithubTree, name: string): Promise<Buffer>
  /** Into a folder that is there (makeFolder). */
  write(tree: GithubTree, name: string, bytes: Buffer, mode: number): Promise<void>
  /** The file's Git blob SHA. */
  sha(tree: GithubTree, name: string): Promise<string>
  /** Makes the folder and those above it. */
  makeFolder(tree: GithubTree, name: string): Promise<void>
  /** Removes the tree with everything in it. A tree that is not there is a no-op. */
  clear(tree: GithubTree): Promise<void>
  /**
   * Unpacks a gzipped tar into the tree, each path without its first `strip` parts. `keep` gets
   * each entry's path as the archive names it, and whether it is a regular file.
   */
  extract(tree: GithubTree, archive: ReadableStream, strip: number, keep: (name: string, file: boolean) => boolean): Promise<void>

  /** What is at a path of the copy: the entry itself, never what a link there points at. */
  entry(name: string): Promise<{ folder: boolean; size: number }>
  /** The names in a folder of the copy. */
  names(name: string): Promise<string[]>
  /** Every file under a folder of the copy, by its path in the copy. */
  filesUnder(name: string): Promise<string[]>
  removeFile(name: string): Promise<void>
  /** Removes a folder of the copy that is empty. */
  removeFolder(name: string): Promise<void>
  /** Moves a file a pull staged to the same path of the copy, replacing a file there. */
  place(name: string): Promise<void>
}

/** A drive under `<data dir>/volumes/<id>`: `copy/`, `pull/`, `versions/`, and one JSON file for each record. */
export class GithubSyncDiskStore implements GithubSyncStore {
  private readonly folder: string
  private volume: LocalMountableVolume | null = null

  constructor(private readonly drive: { id: string; name: string }) {
    this.folder = volumeFolder(drive.id)
  }

  get copy(): LocalMountableVolume {
    if (!this.volume) throw new VolumePreparingError()
    return this.volume
  }

  private at(tree: GithubTree, name: string): string {
    return path.join(tree === 'copy' ? this.copy.config.path : path.join(this.folder, 'pull'), name)
  }

  private versionFile(sha: string): string {
    return path.join(this.folder, 'versions', sha)
  }

  loadState(): Promise<SyncState> {
    return loadSyncState(this.folder)
  }

  saveState(state: SyncState): Promise<void> {
    return saveSyncState(this.folder, state)
  }

  loadEdits(): Promise<GithubEdits> {
    return readJsonFileStrict(path.join(this.folder, 'edits.json'), githubEditsSchema, emptyEdits())
  }

  saveEdits(edits: GithubEdits): Promise<void> {
    return writeJsonFileAtomic(path.join(this.folder, 'edits.json'), githubEditsSchema.parse(edits))
  }

  loadTrees(): Promise<GithubTrees> {
    return loadTrees(this.folder)
  }

  saveTrees(trees: GithubTrees): Promise<void> {
    return saveTrees(this.folder, trees)
  }

  async reset(): Promise<void> {
    await fs.rm(path.join(this.folder, 'pull'), { recursive: true, force: true })
    // The records naming kept versions do not outlive the process.
    await fs.rm(path.join(this.folder, 'versions'), { recursive: true, force: true })
  }

  async open(live: () => void): Promise<{ copied: boolean; caseInsensitive: boolean }> {
    const copy = path.join(this.folder, 'copy')
    const existing = await fs.lstat(copy).catch(error => {
      if (errnoCode(error) === 'ENOENT') return null
      throw error
    })
    live()
    await fs.mkdir(this.folder, { recursive: true })
    const probe = path.join(this.folder, `case-${randomUUID()}-a`)
    let caseInsensitive: boolean
    try {
      live()
      await fs.writeFile(probe, '')
      caseInsensitive = await fs.stat(probe.slice(0, -1) + 'A').then(() => true, () => false)
    } finally { await fs.rm(probe, { force: true }) }
    const resolved = existing && !existing.isSymbolicLink()
      ? await fs.realpath(copy) : path.join(await fs.realpath(this.folder), 'copy')
    this.volume = new LocalMountableVolume(this.drive.id, this.drive.name, { path: resolved })
    return { copied: existing?.isDirectory() === true && !existing.isSymbolicLink(), caseInsensitive }
  }

  async remove(): Promise<void> {
    await fs.rm(this.folder, { recursive: true, force: true })
      .catch(error => { console.warn(`[volumes] Cannot remove GitHub copy ${this.drive.id}:`, error) })
  }

  async keepVersion(sha: string, bytes: Buffer): Promise<void> {
    await fs.mkdir(path.join(this.folder, 'versions'), { recursive: true })
    await fs.writeFile(this.versionFile(sha), bytes)
  }

  version(sha: string): Promise<Buffer | null> {
    return fs.readFile(this.versionFile(sha)).catch(error => { if (missing(error)) return null; throw error })
  }

  dropVersion(sha: string): Promise<void> {
    return fs.rm(this.versionFile(sha), { force: true })
  }

  read(tree: GithubTree, name: string): Promise<Buffer> {
    return fs.readFile(this.at(tree, name))
  }

  write(tree: GithubTree, name: string, bytes: Buffer, mode: number): Promise<void> {
    return fs.writeFile(this.at(tree, name), bytes, { mode })
  }

  sha(tree: GithubTree, name: string): Promise<string> {
    return fileBlobSha(this.at(tree, name))
  }

  async makeFolder(tree: GithubTree, name: string): Promise<void> {
    await fs.mkdir(this.at(tree, name), { recursive: true })
  }

  clear(tree: GithubTree): Promise<void> {
    return fs.rm(this.at(tree, ''), { recursive: true, force: true })
  }

  async extract(tree: GithubTree, archive: ReadableStream, strip: number, keep: (name: string, file: boolean) => boolean): Promise<void> {
    const extractor = tar.x({ cwd: this.at(tree, ''), strip, strict: true, filter: (name, entry) => keep(name, 'type' in entry && entry.type === 'File') })
    await pipeline(Readable.fromWeb(archive), extractor)
  }

  async entry(name: string): Promise<{ folder: boolean; size: number }> {
    const stat = await fs.lstat(this.at('copy', name))
    return { folder: stat.isDirectory(), size: stat.size }
  }

  names(name: string): Promise<string[]> {
    return fs.readdir(this.at('copy', name))
  }

  async filesUnder(name: string): Promise<string[]> {
    const root = this.at('copy', '')
    return (await fs.readdir(this.at('copy', name), { recursive: true, withFileTypes: true })).filter(entry => !entry.isDirectory())
      .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
  }

  removeFile(name: string): Promise<void> {
    return fs.unlink(this.at('copy', name))
  }

  removeFolder(name: string): Promise<void> {
    return fs.rmdir(this.at('copy', name))
  }

  place(name: string): Promise<void> {
    return fs.rename(this.at('pull', name), this.at('copy', name))
  }
}

type MakeStore = (drive: { id: string; name: string }) => GithubSyncStore
const onDisk: MakeStore = drive => new GithubSyncDiskStore(drive)
let make = onDisk

/** Set once at boot by a deployment with its own store. Null is this machine's disk again. */
export function setGithubSyncStore(store: MakeStore | null): void {
  make = store ?? onDisk
}

export function githubSyncStore(drive: { id: string; name: string }): GithubSyncStore {
  return make(drive)
}
