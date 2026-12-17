import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { getDataDir } from '@shared/lib/config/data-dir'
import path from 'node:path'
import { extractGzipTar } from '@shared/lib/utils/archive-extraction'
import { writeFileAtomic } from '@shared/lib/utils/file-storage'
import { LocalMountableVolume } from './local-mountable-volume'
import type { BaseMountableVolume } from './base-mountable-volume'
import type { GithubFile } from './github-schema'

/** The calls of `node:fs/promises` a GitHub drive makes, with Node's meaning and error codes. */
export interface DiskFs {
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
  lstat(path: string): Promise<DiskStat>
  stat(path: string): Promise<DiskStat>
  realpath(path: string): Promise<string>
  readFile(path: string): Promise<Buffer>
  writeFile(path: string, content: string | Uint8Array, options?: { mode?: number }): Promise<void>
  readdir(path: string): Promise<string[]>
  readdir(path: string, options: { recursive: true; withFileTypes: true }): Promise<DiskEntry[]>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
  rmdir(path: string): Promise<void>
}
export interface DiskStat { size: number; mode: number; mtimeMs: number; isDirectory(): boolean; isSymbolicLink(): boolean }
export interface DiskEntry { name: string; parentPath: string; isDirectory(): boolean }

/** What each mount read and sent, kept where it outlives the process. A map returned here saves each change made to it. */
export interface MountRecords {
  /** Every mount with entries of this kind, by mount id. */
  load<T>(kind: string): Map<string, Map<string, T>>
  open<T>(kind: string, mount: string): Map<string, T>
}

/** Files a copy lists before it has their bytes: each comes from GitHub when something first reads it, and is kept. */
export interface OnDemandFiles {
  /** The most files and folders this disk's runtime has the memory to track. */
  readonly maxEntries: number
  /** Whether a change of this many bytes is listed now and downloaded as it is read. */
  defers(bytes: number): boolean
  /** Runs a download of the whole archive. One that takes the process down with it twice makes the next one deferred. */
  downloading<T>(run: () => Promise<T>): Promise<T>
  /** Lists `files`, by their path under `folder`, in place of what is there. */
  list(folder: string, files: Record<string, GithubFile>): void
  /** The blob SHA of a file whose bytes have not come yet. */
  sha(path: string): string | null
  /** Waits for the bytes of the file at `path`, if it is one that lacks them. */
  arrived(path: string): Promise<void>
  /** How a file's bytes are fetched. */
  fetch: (sha: string) => Promise<ReadableStream<Uint8Array>>
}

/** Where one GitHub drive keeps its copy of the repository and what it has not pushed. */
export interface GithubDisk {
  readonly folder: string
  readonly fs: DiskFs
  writeText(path: string, content: string): Promise<void>
  content(path: string): AsyncIterable<Uint8Array>
  extract: typeof extractGzipTar
  /** The copy as the drive's files. `path` is where it is on this disk. */
  volume(id: string, name: string, path: string): BaseMountableVolume<{ path: string }>
  /** Only a disk whose process ends while its mounts live on keeps them. Without it they last as long as the process. */
  readonly records?: MountRecords
  /** Only a disk whose runtime cannot take in any repository whole has this. */
  readonly onDemand?: OnDemandFiles
}

/** A folder of the data dir on this machine. */
function localDisk(id: string): GithubDisk {
  return {
    folder: path.join(getDataDir(), 'volumes', id),
    fs,
    writeText: writeFileAtomic,
    content: file => createReadStream(file),
    extract: extractGzipTar,
    volume: (volumeId, name, folder) => new LocalMountableVolume(volumeId, name, { path: folder }),
  }
}

let open: (id: string) => GithubDisk = localDisk

export function githubDisk(id: string): GithubDisk { return open(id) }

/** For a runtime with no disk of its own; null goes back to the data dir. */
export function setGithubDisk(make: ((id: string) => GithubDisk) | null): void { open = make ?? localDisk }
