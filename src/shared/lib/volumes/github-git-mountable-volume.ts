import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { appState, defineNamespace } from '@shared/lib/app-state'
import { getDataDir } from '@shared/lib/config/data-dir'
import { readJsonFileStrictSync } from '@shared/lib/utils/file-storage'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { VolumeAttention } from '@shared/lib/types/mount'
import { BaseMountableVolume, type VolumeEntry, type VolumeFile } from './base-mountable-volume'
import { githubBrowseSchema, githubTreeEntrySchema, type GithubTreeEntry, type GithubVolumeConfig } from './github-schema'
import { forgetGithubDriveToken, githubDriveToken } from './github-drive-token'
import { githubBlob, githubBranches, githubCreateRepo, githubFolder, githubHead, githubRepo, githubRepos, githubTree, requireGithubAccount } from './github-client'
import { volumeFolderBrowser, volumeFolderCreator } from './volume-folder-browser'
import { volumeFolderNameSchema } from './volume-folders-schema'

// An eventual cache, as the team directory's: two processes may both list a drive, and the later write wins.
const listings = defineNamespace({
  name: 'cache:github-git-listing', consistency: 'eventual', schema: z.array(githubTreeEntrySchema), expiry: { ttlMs: 30_000, onUpdate: 'reset' },
})
/** This process's listing in progress per drive, so concurrent reads make one. */
const loading = new Map<string, Promise<GithubTreeEntry[]>>()

const GITHUB_GIT_NOTE = 'Drives whose source starts with "GitHub" are git clones of their branch. Use normal git commands in them. ' +
  'Run `git pull --rebase` before you start working in the drive. Commit and push your changes before you finish. If a push is rejected, run `git pull --rebase`, resolve any conflicts, and push again. ' +
  'Never force-push. A drive on one folder of a repository shows only that folder, but the folder is a view, not a boundary: ' +
  'git can read and push any file in the repository, so keep your changes inside the drive\'s folder.'

// A rename or transfer keeps a repository's id. Once GitHub redirects or refuses, the next request reads its current name by id.
const currentNames = new Map<number, string | null>()

const OLD_CHANGES_NOTE = 'Changes saved before this drive moved to git may not have reached GitHub. Tell the person, so they can check GitHub and redo what is missing.'

/** Where the host kept a copy of the drive before GitHub drives were git clones. It stays on disk until the drive is deleted. */
const oldCopyFolder = (volumeId: string) => path.join(getDataDir(), 'volumes', volumeId)

export async function removeOldCopy(volumeId: string): Promise<void> {
  await fs.rm(oldCopyFolder(volumeId), { recursive: true, force: true })
}

export async function forgetGithubGitListing(volumeId: string): Promise<void> {
  // A listing still in progress was read before the change, so it is not cached when it lands.
  loading.delete(listings.key(volumeId).path)
  await appState().delete(listings.key(volumeId))
}

/** A GitHub drive the agent's container holds as a git clone. The host shows what the branch holds on GitHub, and changes arrive only by git push. */
/** The paths the old host copy of a drive changed and GitHub may not have: its `edits.json`. */
const oldEditsSchema = z.object({
  unpushed: z.record(z.string(), z.unknown()), held: z.record(z.string(), z.unknown()), blocked: z.record(z.string(), z.unknown()).default({}),
})

export class GithubGitMountableVolume extends BaseMountableVolume<GithubVolumeConfig> {
  static readonly browseFolders = volumeFolderBrowser(githubBrowseSchema, async (query, viewer) => {
    await requireGithubAccount(query.accountId, viewer)
    if (query.repoId === undefined) {
      return { folders: (await githubRepos(query.accountId)).map(repo => ({ id: String(repo.id), name: `${repo.owner.login}/${repo.name}` })) }
    }
    if (!query.branch) return { folders: (await githubBranches({ accountId: query.accountId, repoId: query.repoId })).map(branch => ({ id: branch.name, name: branch.name })) }
    const config = { accountId: query.accountId, repoId: query.repoId, branch: query.branch, path: query.path ?? '' }
    const head = await githubHead(config)
    const entries = await githubFolder(config, head)
    return { folders: entries.filter(entry => entry.type === 'tree')
      .map(entry => ({ id: entry.path, name: path.posix.basename(entry.path) })) }
  })

  // Git has no empty folders, so the one thing the picker makes is a repository, at its top level.
  static readonly createFolder = volumeFolderCreator(z.object({ accountId: z.string().min(1), name: volumeFolderNameSchema }), async ({ accountId, name }, viewer) => {
    await requireGithubAccount(accountId, viewer)
    const repo = await githubCreateRepo(accountId, name)
    return { folder: { id: String(repo.id), name: `${repo.owner.login}/${repo.name}` } }
  })

  readonly type = 'github'
  readonly cacheMode = 'local'
  override readonly git = { branch: this.config.branch, path: this.config.path }

  constructor(id: string, name: string, config: GithubVolumeConfig, readonly volumeId = id) {
    super(id, name, config)
  }

  override get sourceLabel(): string { return `GitHub · ${this.config.owner}/${this.config.repo}@${this.config.branch}${this.config.path ? `/${this.config.path}` : ''}` }

  override get agentNote(): string { return GITHUB_GIT_NOTE }

  override async gitRemote(): Promise<{ url: string; authorization: string; accountId: string }> {
    const token = await githubDriveToken(this.config)
    let name = currentNames.get(this.config.repoId)
    if (name === null) {
      const repo = await githubRepo(this.config)
      name = `${repo.owner.login}/${repo.name}`
      currentNames.set(this.config.repoId, name)
    }
    return {
      url: `https://github.com/${name ?? `${this.config.owner}/${this.config.repo}`}.git`,
      authorization: `Basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`,
      accountId: this.config.accountId,
    }
  }

  override forgetGitRemote(): void {
    forgetGithubDriveToken(this.config)
    currentNames.set(this.config.repoId, null)
  }

  /** How many files the old copy's edits.json names as changes GitHub may lack, or null when it cannot be read. */
  private oldChanges(): number | null {
    try {
      const edits = readJsonFileStrictSync(path.join(oldCopyFolder(this.volumeId), 'edits.json'), oldEditsSchema, { unpushed: {}, held: {}, blocked: {} })
      return new Set([edits.unpushed, edits.held, edits.blocked].flatMap(names => Object.keys(names))).size
    } catch {
      return null
    }
  }

  // Deleting the drive deletes the old copy, so the delete dialog counts them.
  override get attention(): VolumeAttention | null {
    const unsynced = this.oldChanges()
    return unsynced ? { unsynced } : null
  }

  /** Said while the old copy names changes, or its edits.json cannot be read and may. */
  override get driveNote(): string | null {
    return this.oldChanges() === 0 ? null : `${JSON.stringify(this.mountPath)}: ${OLD_CHANGES_NOTE}`
  }

  override async health(): Promise<VolumeEntry> {
    await this.entries()
    await githubDriveToken(this.config)
    return { name: '', kind: 'directory', size: 0, mtimeMs: 0 }
  }

  private async entries(): Promise<GithubTreeEntry[]> {
    const key = listings.key(this.volumeId)
    const cached = await appState().get(key)
    if (cached) return cached.value
    const running = loading.get(key.path)
    if (running) return running
    const started: Promise<GithubTreeEntry[]> = githubHead(this.config).then(head => githubTree(this.config, head))
      .then(tree => tree.filter(item => item.mode !== '120000' && item.type !== 'commit'))
      .then(async entries => { if (loading.get(key.path) === started) await appState().set(key, entries); return entries })
      .finally(() => { if (loading.get(key.path) === started) loading.delete(key.path) })
    loading.set(key.path, started)
    return started
  }

  private full(name: string): string {
    return [this.config.path, name].filter(Boolean).join('/')
  }

  private toEntry(entry: GithubTreeEntry): VolumeEntry {
    return { name: path.posix.basename(entry.path), kind: entry.type === 'tree' ? 'directory' : 'file', size: entry.size ?? 0, mtimeMs: 0 }
  }

  async list(name: string): Promise<VolumeEntry[]> {
    if ((await this.stat(name)).kind !== 'directory') throw new WorkspaceFileError('not-a-directory')
    const folder = this.full(name)
    return (await this.entries())
      .filter(entry => path.posix.dirname(entry.path) === (folder || '.'))
      .map(entry => this.toEntry(entry))
  }

  async stat(name: string): Promise<VolumeEntry> {
    const entries = await this.entries()
    if (!name) return { name: '', kind: 'directory', size: 0, mtimeMs: 0 }
    const found = entries.find(entry => entry.path === this.full(name))
    if (!found) throw new WorkspaceFileError('not-found')
    return this.toEntry(found)
  }

  async read(name: string): Promise<VolumeFile> {
    const found = (await this.entries()).find(entry => entry.path === this.full(name))
    if (!found) throw new WorkspaceFileError('not-found')
    if (found.type !== 'blob') throw new WorkspaceFileError('not-a-file')
    const bytes = await githubBlob(this.config, found.sha)
    return {
      size: bytes.length,
      stream: range => new Blob([new Uint8Array(range ? bytes.subarray(range.start, range.end + 1) : bytes)]).stream(),
      close: async () => {},
    }
  }

  private refuse(): never {
    throw new WorkspaceFileError('not-accessible', 'This GitHub drive changes only through git: commit and push from the agent\'s clone.')
  }

  async write(): Promise<void> { this.refuse() }
  async delete(): Promise<void> { this.refuse() }
  async mkdir(): Promise<void> { this.refuse() }
  async move(): Promise<void> { this.refuse() }
}

export async function prepareGithubVolume(config: GithubVolumeConfig, creator?: { userId: string | null }) {
  if (!creator) throw new Error('A volume creator is required')
  await requireGithubAccount(config.accountId, creator)
  const head = await githubHead(config)
  if (config.path) await githubFolder(config, head)
  const repo = await githubRepo(config)
  await githubDriveToken(config)
  const { accountId, repoId, branch, path: folder } = config
  return { name: path.posix.basename(folder) || repo.name, config: { accountId, repoId, branch, path: folder, owner: repo.owner.login, repo: repo.name } }
}
