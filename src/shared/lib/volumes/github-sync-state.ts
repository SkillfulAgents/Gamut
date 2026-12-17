import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ZodType } from 'zod'
import { parseJsonStrict } from '@shared/lib/utils/file-storage'
import { errnoCode } from '@shared/lib/agent-actor/local-file-ops'
import type { GithubTrees } from './github-client'
import type { GithubDisk } from './github-disk'
import { githubEditsSchema, githubSyncStateSchema, githubTreesSchema, type GithubEdits, type SyncState } from './github-schema'

async function readJson<T>(disk: GithubDisk, name: string, schema: ZodType<T>, absent: T): Promise<T> {
  const file = path.join(disk.folder, name)
  const content = await disk.fs.readFile(file).catch(error => { if (errnoCode(error) === 'ENOENT') return null; throw error })
  return content ? parseJsonStrict(file, content.toString('utf8'), schema) : absent
}

function writeJson(disk: GithubDisk, name: string, value: unknown): Promise<void> {
  return disk.writeText(path.join(disk.folder, name), JSON.stringify(value))
}

export function emptySyncState(): SyncState {
  return { version: 1, base: null, files: {} }
}

export function loadSyncState(disk: GithubDisk): Promise<SyncState> {
  return readJson(disk, 'sync.json', githubSyncStateSchema, emptySyncState())
}

export async function saveSyncState(disk: GithubDisk, state: SyncState): Promise<void> {
  await disk.fs.mkdir(disk.folder, { recursive: true })
  await writeJson(disk, 'sync.json', githubSyncStateSchema.parse(state))
}

export function emptyEdits(): GithubEdits {
  return { version: 1, unpushed: {}, held: {}, stopped: null, ignores: [], links: [], blocked: {}, markers: {} }
}

export function loadEdits(disk: GithubDisk): Promise<GithubEdits> {
  return readJson(disk, 'edits.json', githubEditsSchema, emptyEdits())
}

export function saveEdits(disk: GithubDisk, edits: GithubEdits): Promise<void> {
  return writeJson(disk, 'edits.json', githubEditsSchema.parse(edits))
}

const treesFile = (disk: GithubDisk) => path.join(disk.folder, 'trees.json')

/** The folder listings of the last walk of a repository too large for one listing. Only a cache: unreadable is empty. */
export async function loadTrees(disk: GithubDisk): Promise<GithubTrees> {
  try { return new Map(Object.entries(githubTreesSchema.parse(JSON.parse((await disk.fs.readFile(treesFile(disk))).toString('utf8'))).trees)) }
  catch { return new Map() }
}

export async function saveTrees(disk: GithubDisk, trees: GithubTrees): Promise<void> {
  if (!trees.size) return disk.fs.rm(treesFile(disk), { force: true })
  await disk.writeText(treesFile(disk), JSON.stringify(githubTreesSchema.parse({ version: 1, trees: Object.fromEntries(trees) })))
}

export function blobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

export async function fileBlobSha(disk: GithubDisk, file: string): Promise<string> {
  const listed = disk.onDemand?.sha(file)
  if (listed) return listed
  const stat = await disk.fs.lstat(file)
  const hash = createHash('sha1').update(`blob ${stat.size}\0`)
  for await (const chunk of disk.content(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** Paths that are one name on a disk that ignores case. */
export function snapshotCollisions(paths: string[]): string[][] {
  const names = new Map<string, Set<string>>()
  for (const name of paths) {
    const parts = name.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join('/')
      const key = path.normalize('NFC').toLowerCase()
      const aliases = names.get(key) ?? new Set<string>()
      aliases.add(path)
      names.set(key, aliases)
    }
  }
  return [...names.values()].filter(names => names.size > 1).map(names => [...names])
}
