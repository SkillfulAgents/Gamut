import path from 'node:path'
import pLimit from 'p-limit'
import ignore from 'ignore'
import { defineLease, LeaseWaitTimeoutError } from '@shared/lib/app-state/lease'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import {
  githubBlob, githubCommitInfo, githubCreateBlob, githubCreateCommit, githubCreateTree, githubFolderSha, githubHead, githubRepoNodeId, githubTreeEntries, githubUpdateRef,
} from './github-client'
import { checkGithubDrive, readGithubDrive, stateIs, writeGithubDrive, type GithubDrive } from './github-drive'
import { decodeCommit, decodeTree, type TreeEntry } from './git/objects'
import { gitStore, type GitStore } from './git/store'

/** Largest file one push sends: Composio took a 600 KB blob and refused 1,000 KB of JSON. */
export const GITHUB_FILE_BYTES = 700_000
/** A push GitHub must take inside one request: more than this is refused before any GitHub write. */
const PUSH_FILES = 100
const PUSH_BYTES = 10_000_000
/** Changed paths one tree call carries: past a few thousand, its JSON passes Composio's 1 MB cap. */
const PUSH_PATHS = 3_000
/** Git's tree with no entries: GitHub drops an emptied folder. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MOVED = 'GitHub moved: run git pull (merge) and push again'
const DRIVE_MOVED = 'the drive moved: run git pull (merge) and push again'
const publishClaims = defineLease({ name: 'claim:github-drive-publish', ttlMs: 30_000 })

interface Change { path: string; entry: TreeEntry | null; before: TreeEntry | null }

async function tree(store: GitStore, sha: string | null): Promise<TreeEntry[]> {
  if (!sha) return []
  const object = await store.get(sha)
  if (object?.type !== 'tree') throw new Error(`The drive's copy is missing tree ${sha}`)
  return decodeTree(object.body)
}

/** Files, links and submodules that differ between two trees, each with its entry before and after. */
async function diff(store: GitStore, before: string | null, after: string | null, folder = '', changes: Change[] = []): Promise<Change[]> {
  if (before === after) return changes
  const old = new Map((await tree(store, before)).map(entry => [entry.name, entry]))
  for (const entry of await tree(store, after)) {
    const previous = old.get(entry.name) ?? null
    old.delete(entry.name)
    if (previous?.sha === entry.sha && previous.mode === entry.mode) continue
    const path = folder ? `${folder}/${entry.name}` : entry.name
    const wasFolder = previous?.mode === '40000'
    if (entry.mode === '40000') {
      await diff(store, wasFolder ? previous.sha : null, entry.sha, path, changes)
      if (previous && !wasFolder) changes.push({ path, entry: null, before: previous })
    } else {
      if (wasFolder) await diff(store, previous.sha, null, path, changes)
      changes.push({ path, entry, before: wasFolder ? null : previous })
    }
  }
  for (const [name, entry] of old) {
    const path = folder ? `${folder}/${name}` : name
    if (entry.mode === '40000') await diff(store, entry.sha, null, path, changes)
    else changes.push({ path, entry: null, before: entry })
  }
  return changes
}

/**
 * Whether a new path is excluded by a `.gitignore`: those above a folder drive, read from GitHub, then the pushed
 * tree's own, which `git add -f` passes. A tracked path stays pushable, as git keeps it.
 */
async function ignoreCheck(drive: GithubDrive, store: GitStore, githubHead: string, root: string) {
  const above: { dir: string; text: string }[] = []
  let sha = githubHead
  let dir = ''
  for (const part of drive.config.path ? drive.config.path.split('/') : []) {
    const entries = await githubTreeEntries(drive.config, sha)
    const gitignore = entries.find(entry => entry.path === '.gitignore' && entry.type === 'blob')
    if (gitignore) above.push({ dir, text: (await githubBlob(drive.config, gitignore.sha)).toString('utf8') })
    const next = entries.find(entry => entry.path === part && entry.type === 'tree')
    if (!next) break
    sha = next.sha
    dir = dir ? `${dir}/${part}` : part
  }
  const trees = new Map<string, Promise<TreeEntry[]>>()
  const entriesOf = (sha: string) => {
    const entries = trees.get(sha) ?? tree(store, sha)
    trees.set(sha, entries)
    return entries
  }
  return async (file: string) => {
    const rules = [...above]
    let folder: string | undefined = root
    const parts = file.split('/')
    for (let i = 0; folder && i < parts.length; i++) {
      const entries = await entriesOf(folder)
      const gitignore = entries.find(entry => entry.name === '.gitignore' && entry.mode !== '40000')
      if (gitignore) rules.push({ dir: path.posix.join(drive.config.path, ...parts.slice(0, i)), text: (await store.get(gitignore.sha))?.body.toString('utf8') ?? '' })
      folder = entries.find(entry => entry.name === parts[i] && entry.mode === '40000')?.sha
    }
    const full = repositoryPath(drive, file)
    let result = false
    for (const { dir: base, text } of rules) {
      const test = ignore({ ignorecase: false }).add(text).test(base && base !== '.' ? full.slice(base.length + 1) : full)
      if (test.ignored) result = true
      if (test.unignored) result = false
    }
    return result
  }
}

/** Why each path cannot reach GitHub, as main holds them: workflows, links and submodules, ignored files, the size cap. */
async function holds(drive: GithubDrive, store: GitStore, githubHead: string, root: string, changes: Change[], known: Set<string>): Promise<string[]> {
  const isIgnored = await ignoreCheck(drive, store, githubHead, root)
  const reasons: string[] = []
  for (const { path: file, entry, before } of changes) {
    if (repositoryPath(drive, file).startsWith('.github/workflows/')) reasons.push(`${file} (workflow files are not pushed)`)
    else if ([entry?.mode, before?.mode].some(mode => mode === '120000' || mode === '160000')) reasons.push(`${file} (links and submodules are not pushed)`)
    else if (entry && !known.has(entry.sha) && ((await store.raw(entry.sha))?.size ?? 0) > GITHUB_FILE_BYTES) reasons.push(`${file} (over ${GITHUB_FILE_BYTES / 1000} KB)`)
    else if (entry && !before && await isIgnored(file)) reasons.push(`${file} (ignored by a .gitignore)`)
  }
  return reasons
}

const repositoryPath = (drive: GithubDrive, path: string) => drive.config.path ? `${drive.config.path}/${path}` : path
/** Git names a pulled branch by its remote's URL, here the host's git route: GitHub's history names the repository instead. */
const githubMessage = (drive: GithubDrive, message: string) =>
  message.replaceAll(/https?:\/\/[^\s/]+\/api\/volumes\/[^\s/]+\/git(?=[\s"':;]|$)/g, `https://github.com/${drive.config.owner}/${drive.config.repo}`)

/**
 * Publishes the drive's push `previous..next` as one GitHub commit: the changed paths on GitHub's own tree, so
 * paths the host does not hold stay. Objects go up with no lock (unreferenced ones are harmless). The lease covers
 * only reading GitHub's ref, moving it with `beforeOid`, and the row write.
 * Returns null when published, else the refusal the pusher sees.
 */
export async function publishGithubDrive(drive: GithubDrive, previous: string, next: string, agentSlug?: string): Promise<string | null> {
  const store = gitStore(drive.id)
  const row = await readGithubDrive(drive.id)
  if (!row?.githubHead || row.hostHead !== previous) return DRIVE_MOVED
  const githubHeadBefore = row.githubHead
  const tip = await store.get(next)
  if (tip?.type !== 'commit') return 'the pushed commit is missing'
  const commit = decodeCommit(tip.body)
  // A pull before the push makes the tip git's merge, and GitHub gets one commit: name it by the agent's own last commit.
  let named = commit
  while (named.parents.length > 1) {
    const mine = await store.get(named.parents[0])
    if (mine?.type !== 'commit') break
    named = decodeCommit(mine.body)
  }
  const base = decodeCommit((await store.get(previous))?.body ?? Buffer.alloc(0)).tree
  const changes = await diff(store, base, commit.tree)
  // A renamed or re-moded file is already on GitHub.
  const known = new Set(changes.flatMap(change => change.before ? [change.before.sha] : []))

  const tooLarge = `the push is too large for one GitHub commit (at most ${PUSH_PATHS} changed paths, ${PUSH_FILES} new files and ${PUSH_BYTES / 1_000_000} MB): push part of it, then the rest`
  const blobs = [...new Set(changes.flatMap(change => change.entry && !known.has(change.entry.sha) ? [change.entry.sha] : []))]
  if (changes.length > PUSH_PATHS || blobs.length > PUSH_FILES) return tooLarge
  const held = changes.length ? await holds(drive, store, githubHeadBefore, commit.tree, changes, known) : []
  if (held.length) return `these paths cannot be pushed to GitHub: ${held.join(', ')}`
  const sizes = await Promise.all(blobs.map(async sha => (await store.raw(sha))?.size ?? 0))
  if (sizes.reduce((sum, size) => sum + size, 0) > PUSH_BYTES) return tooLarge

  try {
    let published = githubHeadBefore
    if (changes.length) {
      const limit = pLimit(4)
      await Promise.all(blobs.map(sha => limit(async () => {
        const blob = await store.get(sha)
        if (!blob || await githubCreateBlob(drive.config, blob.body) !== sha) throw new Error(`GitHub stored ${sha} differently`)
      })))
      const root = await githubCreateTree(drive.config, (await githubCommitInfo(drive.config, githubHeadBefore)).tree.sha, changes.map(({ path, entry, before }) => {
        const mode = (entry ?? before)?.mode ?? '100644'
        return { path: repositoryPath(drive, path), mode, type: 'blob' as const, sha: entry?.sha ?? null }
      }))
      // Git names a tree by its content, so GitHub's folder must equal the pushed one.
      if ((await githubFolderSha(drive.config, root) ?? EMPTY_TREE) !== commit.tree) throw new Error('GitHub built a different folder than the push')
      published = await githubCreateCommit(drive.config, {
        message: githubMessage(drive, named.message), tree: root, parents: [githubHeadBefore],
        author: { name: commit.author.name, email: commit.author.email, date: new Date(commit.author.time * 1000).toISOString() },
      })
    }
    const nodeId = changes.length ? await githubRepoNodeId(drive.config) : null

    const claim = await publishClaims.acquireWhenFree(publishClaims.key(drive.id), { timeoutMs: 10_000 })
    if (!claim.acquired) return 'another push to this drive is running: push again'
    return await publishClaims.hold(claim.lease, async holding => {
      await holding.confirm({ minRemainingMs: 15_000 })
      // Another push, one that changed no file, may have moved the drive alone since this one began.
      if ((await readGithubDrive(drive.id))?.hostHead !== previous) return DRIVE_MOVED
      if (await githubHead(drive.config) !== githubHeadBefore) return await refused(drive)
      // A push that changes no file (a merge of GitHub's own commit) moves only the drive.
      if (nodeId) try {
        await githubUpdateRef(drive.config, nodeId, githubHeadBefore, published, agentSlug ? [agentSlug] : [])
      } catch (error) {
        if (error instanceof WorkspaceFileError && await githubHead(drive.config).catch(() => null) !== githubHeadBefore) return await refused(drive)
        throw error
      }
      await holding.confirm()
      return await moveRow(drive.id, previous, next, published) ? null : MOVED
    })
  } catch (error) {
    if (error instanceof LeaseWaitTimeoutError) return 'another push to this drive is running: push again'
    return `GitHub refused the push: ${error instanceof Error ? error.message : 'unknown error'}`
  }
}

async function moveRow(volumeId: string, previous: string, next: string, githubHead: string) {
  return await writeGithubDrive(volumeId, { hostHead: next, githubHead, etag: null }, stateIs('hostHead', previous))
}

/** GitHub moved since the drive's copy: check now, so the import that follows makes the pull bring it. */
async function refused(drive: GithubDrive) {
  await checkGithubDrive(drive, true)
  return MOVED
}
