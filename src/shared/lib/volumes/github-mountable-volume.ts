import fs from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import pLimit from 'p-limit'
import { z } from 'zod'
import { BaseMountableVolume, type VolumeEntry, type VolumeFile } from './base-mountable-volume'
import type { VolumeAttention } from '@shared/lib/types/mount'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { getDataDir } from '@shared/lib/config/data-dir'
import { readJsonFileStrictSync } from '@shared/lib/utils/file-storage'
import { githubBrowseSchema, type GithubVolumeConfig } from './github-schema'
import { githubBranches, githubCreateRepo, githubFolder, githubHead, githubRepo, githubRepos, requireGithubAccount } from './github-client'
import { checkGithubDrive, githubDriveHead, lastGithubDriveReports, lastGithubDriveState, readGithubDrive, readGithubDriveReports, type GithubDrive } from './github-drive'
import { GITHUB_FILE_BYTES, publishGithubDrive } from './github-publish'
import { decodeCommit, decodeTree, type TreeEntry } from './git/objects'
import { gitStore } from './git/store'
import type { GitRepo } from './git/server'
import { volumeFolderBrowser, volumeFolderCreator } from './volume-folder-browser'
import { volumeFolderNameSchema } from './volume-folders-schema'
import { VolumePreparingError } from './volume-error'

const FIRST_COPY_WAIT_MS = 120_000

// TODO: delete recoveryFolder, oldEditsSchema, removeRecoveryCopy, recovered() and the recovery notes once desktop no longer upgrades from 0.7.x, the last release with the file-copy sync.
/** Where the host kept its copy of the drive before GitHub drives became git. Kept as the recovery copy until the drive is deleted. */
const recoveryFolder = (volumeId: string) => path.join(getDataDir(), 'volumes', volumeId)
/** The old copy's record of paths GitHub may not have: unpushed edits, held files, and files a pull could not place. */
const oldEditsSchema = z.object({
  unpushed: z.record(z.string(), z.unknown()), held: z.record(z.string(), z.unknown()), blocked: z.record(z.string(), z.unknown()).default({}),
})

export async function removeRecoveryCopy(volumeId: string): Promise<void> {
  try {
    await fs.rm(recoveryFolder(volumeId), { recursive: true, force: true })
  } catch (error) {
    // Cloudflare's fs.rm throws ENOENT despite `force`, and cloud drives never have this folder.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Files counted in recovery copies whose record cannot be read: the copy no longer changes, so once per process. */
const copyCounts = new Map<string, number>()

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

const GITHUB_NOTE = 'Drives whose source starts with "GitHub" are git repositories of their branch. Use normal git commands in them. ' +
  'Files can change while you work: new commits from GitHub arrive within a minute while you have no uncommitted changes or unpushed commits. ' +
  'Commit and push to publish your changes to GitHub. If a push is refused because GitHub moved, run `git pull` (a merge), then push again. ' +
  `A push is refused whole if it changes files over ${GITHUB_FILE_BYTES / 1000} KB, links, submodules, .github/workflows/, or files a .gitignore excludes.`

const GITHUB_READ_ONLY_NOTE = 'Read-only drives that are git repositories are for reading. Do not edit, commit or push in them: a push is refused and edits are dropped.'

/** A GitHub drive held by the host as git objects. The container mounts it with git; people read the host's copy here. */
export class GithubMountableVolume extends BaseMountableVolume<GithubVolumeConfig> {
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
  override readonly git = { branch: this.config.branch }
  private readonly drive: GithubDrive

  constructor(id: string, name: string, config: GithubVolumeConfig, readonly volumeId = id, private readonly agentSlug?: string) {
    super(id, name, config)
    this.drive = { id: volumeId, config }
  }

  override get sourceLabel(): string { return `GitHub · ${this.config.owner}/${this.config.repo}@${this.config.branch}${this.config.path ? `/${this.config.path}` : ''}` }

  override get agentNote(): string { return GITHUB_NOTE }

  override get readOnlyNote(): string { return GITHUB_READ_ONLY_NOTE }

  /** How many files the recovery copy holds that GitHub may lack. An unreadable record may hide some, so every file in the copy counts. */
  private recovered(): number {
    try {
      const edits = readJsonFileStrictSync(path.join(recoveryFolder(this.volumeId), 'edits.json'), oldEditsSchema, { unpushed: {}, held: {}, blocked: {} })
      return new Set([edits.unpushed, edits.held, edits.blocked].flatMap(names => Object.keys(names))).size
    } catch {
      let count = copyCounts.get(this.volumeId)
      if (count === undefined) {
        try {
          count = readdirSync(path.join(recoveryFolder(this.volumeId), 'copy'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length
        } catch {
          count = 0
        }
        copyCounts.set(this.volumeId, count)
      }
      return count
    }
  }

  /**
   * What GitHub lacks: the agents' unpushed commits and uncommitted changes, and the recovery copy's files. An agent's
   * attachment counts only its own work, which detaching loses. Deleting needs every agent detached, so its dialog
   * counts only the recovery copy.
   */
  override get attention(): VolumeAttention | null {
    const row = lastGithubDriveState.get(this.volumeId)
    const reports = (lastGithubDriveReports.get(this.volumeId) ?? []).filter(report => !this.agentSlug || report.agentSlug === this.agentSlug)
    const commits = reports.reduce((sum, report) => sum + report.ahead, 0)
    const edits = reports.reduce((sum, report) => sum + report.dirty, 0)
    const holders = reports.filter(report => report.ahead || report.dirty).length
    const recovered = this.recovered()
    const unsynced = commits + edits + (this.agentSlug ? 0 : recovered)
    const work = [commits && plural(commits, 'unpushed commit'), edits && plural(edits, 'uncommitted change')].filter(Boolean).join(' and ')
    const behind = this.agentSlug ? reports[0]?.behind ?? 0 : 0
    const detail = [
      row?.status === 'paused' ? row.error ?? 'GitHub refused access.' : null,
      work ? `${this.agentSlug ? 'This agent has' : `${plural(holders, 'agent')} ${holders === 1 ? 'has' : 'have'}`} ${work}.` : null,
      work && behind ? `It is ${plural(behind, 'commit')} behind GitHub until the agent pushes or pulls.` : null,
      recovered ? `${plural(recovered, 'file')} saved before this drive moved to git may not be on GitHub. They are in ${path.join(recoveryFolder(this.volumeId), 'copy')}.` : null,
    ].filter(Boolean).join('\n')
    const label = row?.status === 'paused' ? 'Sync paused' : work ? 'Unpushed' : recovered ? 'Unsynced files' : null
    return label ? { badge: { label, tone: 'warning' }, detail, unsynced } : null
  }

  override get driveNote(): string | null {
    return this.recovered() === 0 ? null : `${JSON.stringify(this.mountPath)}: changes saved before this drive moved to git may not have reached GitHub. Tell the person, so they can check the drive's recovery copy.`
  }

  /** The drive as a git repository for the container, acting for the agent whose request it serves. */
  gitRepo(): GitRepo {
    return {
      branch: this.config.branch, store: gitStore(this.volumeId),
      head: async ({ check }) => check ? await githubDriveHead(this.drive) : (await readGithubDrive(this.volumeId))?.hostHead ?? null,
      publish: (previous, next) => publishGithubDrive(this.drive, previous, next, this.agentSlug),
    }
  }

  /** The host copy's root tree, after the freshness check. */
  private async root(): Promise<string> {
    const row = await checkGithubDrive(this.drive)
    // A reason marks a failed first copy, which the card shows as missing: a copy still running carries none.
    if (!row.hostHead) throw new VolumePreparingError(row.status === 'paused' ? row.error ?? 'GitHub refused access.' : undefined)
    const commit = await gitStore(this.volumeId).get(row.hostHead)
    if (commit?.type !== 'commit') throw new WorkspaceFileError('not-accessible', 'The drive\'s copy is unreadable.')
    return decodeCommit(commit.body).tree
  }

  /** The entry at `name`, and the folder entries it holds when it is a folder. */
  private async find(name: string): Promise<{ entry: TreeEntry; children: TreeEntry[] | null }> {
    const store = gitStore(this.volumeId)
    let entry: TreeEntry = { mode: '40000', name: '', sha: await this.root() }
    for (const part of name ? name.split('/') : []) {
      const folder = entry.mode === '40000' ? await store.get(entry.sha) : null
      const next = folder && decodeTree(folder.body).find(child => child.name === part)
      if (!next) throw new WorkspaceFileError('not-found')
      entry = next
    }
    const folder = entry.mode === '40000' ? await store.get(entry.sha) : null
    return { entry, children: folder ? decodeTree(folder.body) : null }
  }

  private async toEntry(entry: TreeEntry): Promise<VolumeEntry> {
    if (entry.mode === '40000') return { name: entry.name, kind: 'directory', size: 0, mtimeMs: 0 }
    return { name: entry.name, kind: 'file', size: (await gitStore(this.volumeId).raw(entry.sha))?.size ?? 0, mtimeMs: 0 }
  }

  /** Reads the agents' reports beside the freshness check, so the summary's attention line has both. */
  override async health(): Promise<VolumeEntry> {
    const [entry] = await Promise.all([this.stat(''), readGithubDriveReports(this.volumeId)])
    return entry
  }

  /** The first copy can take minutes for a large repository: an agent's start waits for it, as main's first copy does, up to a bound. */
  override async whenReady(): Promise<void> {
    await githubDriveHead(this.drive, FIRST_COPY_WAIT_MS).catch(() => {})
  }

  async list(name: string): Promise<VolumeEntry[]> {
    const { children } = await this.find(name)
    if (!children) throw new WorkspaceFileError('not-a-directory')
    const limit = pLimit(8)
    return Promise.all(children.filter(child => child.mode !== '160000').map(child => limit(() => this.toEntry(child))))
  }

  async stat(name: string): Promise<VolumeEntry> {
    return this.toEntry((await this.find(name)).entry)
  }

  async read(name: string): Promise<VolumeFile> {
    const { entry } = await this.find(name)
    if (entry.mode === '40000' || entry.mode === '160000') throw new WorkspaceFileError('not-a-file')
    const blob = await gitStore(this.volumeId).get(entry.sha)
    if (!blob) throw new WorkspaceFileError('not-accessible')
    const bytes = blob.body
    return {
      size: bytes.length,
      stream: range => new Blob([new Uint8Array(range ? bytes.subarray(range.start, range.end + 1) : bytes)]).stream(),
      close: async () => {},
    }
  }

  private refuse(): never {
    throw new WorkspaceFileError('not-accessible', 'This GitHub drive changes only through git: an agent commits and pushes.')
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
  return { name: path.posix.basename(config.path) || repo.name, config: { ...config, owner: repo.owner.login, repo: repo.name } }
}
