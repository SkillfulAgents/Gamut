// @libsql-must-pass
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { perTestDatabase } from '@shared/lib/db/testing/per-test-database'
import { volumeDefinitions } from '@shared/lib/db/schema'
import { setBlobStore } from '@shared/lib/blob-store/blob-store'
import { closeAppState, initializeAppState } from '@shared/lib/app-state/app-state'
import { createLocalAppState, LocalAppStateBackend } from '@shared/lib/app-state/local-app-state'

const database = perTestDatabase()
vi.mock('@shared/lib/db', () => ({ get db() { return database.db } }))
const { client, check } = vi.hoisted(() => ({
  client: {
    githubBlob: vi.fn(), githubCommitInfo: vi.fn(), githubCreateBlob: vi.fn(), githubCreateCommit: vi.fn(), githubCreateTree: vi.fn(), githubFolderSha: vi.fn(), githubHead: vi.fn(),
    githubRepoNodeId: vi.fn(), githubTreeEntries: vi.fn(), githubUpdateRef: vi.fn(),
  },
  check: vi.fn(),
}))
vi.mock('./github-client', () => client)
vi.mock('./github-drive', async original => ({ ...await original(), checkGithubDrive: check }))
import { INITIAL_GITHUB_DRIVE_STATE, readGithubDrive, writeGithubDrive } from './github-drive'
import { publishGithubDrive } from './github-publish'
import { isGitType, objectSha } from './git/objects'
import { gitStore } from './git/store'

const memory = new Map<string, Uint8Array>()
setBlobStore({ get: async key => memory.get(key) ?? null, put: async (key, bytes) => { memory.set(key, bytes) }, delete: async key => { memory.delete(key) } })
const config = { accountId: 'a', repoId: 1, owner: 'o', repo: 'r', branch: 'main', path: 'docs' }
const drive = { id: 'v1', config }
const githubBefore = '1'.repeat(40)
const published = 'c'.repeat(40)
const readme = 'e'.repeat(40)
const rules = '9'.repeat(40)
const githubTree = 'b'.repeat(40)

const dir = mkdtempSync(path.join(tmpdir(), 'publish-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const env = { ...process.env, GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com', GIT_AUTHOR_DATE: '1765000000 +0000' }
const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env }).toString().trim()
const commit = async (message?: string) => {
  if (message) {
    git('add', '-A')
    git('commit', '-qm', message)
  }
  for (const sha of git('rev-list', '--objects', 'HEAD').split('\n').map(entry => entry.split(' ')[0])) {
    const type = git('cat-file', '-t', sha)
    if (!isGitType(type)) throw new Error(type)
    await gitStore('v1').put({ type, body: execFileSync('git', ['-C', dir, 'cat-file', type, sha]) })
  }
  return git('rev-parse', 'HEAD')
}
let first = ''

beforeAll(async () => {
  git('init', '-q', '-b', 'main')
  writeFileSync(path.join(dir, 'a.md'), 'alpha\n')
  writeFileSync(path.join(dir, '.gitignore'), '*.tmp\n')
  first = await commit('first')
  await initializeAppState(createLocalAppState({ backend: new LocalAppStateBackend() }))
})
afterAll(() => closeAppState())

describe('publishing a drive push', () => {
  beforeEach(async () => {
    vi.resetAllMocks()
    await database.db.insert(volumeDefinitions).values({ id: 'v1', visibility: 'public', name: 'docs', type: 'github', config: JSON.stringify(config), createdAt: new Date(), updatedAt: new Date() }).run()
    await writeGithubDrive('v1', { ...INITIAL_GITHUB_DRIVE_STATE, hostHead: first, githubHead: githubBefore, status: 'ready' })
    client.githubHead.mockResolvedValue(githubBefore)
    client.githubCreateBlob.mockImplementation(async (_config, body: Buffer) => objectSha({ type: 'blob', body }))
    client.githubCommitInfo.mockResolvedValue({ tree: { sha: githubTree } })
    client.githubCreateTree.mockResolvedValue('d'.repeat(40))
    client.githubTreeEntries.mockResolvedValue([
      { path: 'README.md', mode: '100644', type: 'blob', sha: readme }, { path: '.gitignore', mode: '100644', type: 'blob', sha: rules },
      { path: 'docs', mode: '040000', type: 'tree', sha: 'f'.repeat(40) },
    ])
    // The folder in the root GitHub's tree call builds is the pushed one.
    client.githubFolderSha.mockImplementation(async () => git('rev-parse', 'HEAD^{tree}'))
    client.githubBlob.mockResolvedValue(Buffer.from('*.log\n'))
    client.githubCreateCommit.mockResolvedValue(published)
    client.githubRepoNodeId.mockResolvedValue('R_1')
  })

  it('sends only the changed paths on GitHub\'s tree, so paths the host lacks stay, and moves the branch from the head it saw', async () => {
    mkdirSync(path.join(dir, 'sub'), { recursive: true })
    writeFileSync(path.join(dir, 'sub/run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    git('mv', 'a.md', 'renamed.md')
    const second = await commit('Add a script\n\nWith a body.')
    expect(await publishGithubDrive(drive, first, second, 'writer')).toBeNull()
    expect(client.githubCreateBlob).toHaveBeenCalledOnce()
    expect(client.githubCreateTree).toHaveBeenCalledOnce()
    expect(client.githubCreateTree).toHaveBeenCalledWith(config, githubTree, expect.arrayContaining([
      { path: 'docs/sub/run.sh', mode: '100755', type: 'blob', sha: git('rev-parse', 'HEAD:sub/run.sh') },
      { path: 'docs/renamed.md', mode: '100644', type: 'blob', sha: git('rev-parse', 'HEAD:renamed.md') },
      { path: 'docs/a.md', mode: '100644', type: 'blob', sha: null },
    ]))
    expect(client.githubCreateTree.mock.calls[0]?.[2]).toHaveLength(3)
    expect(client.githubCreateCommit).toHaveBeenCalledWith(config, expect.objectContaining({
      message: 'Add a script\n\nWith a body.\n', tree: 'd'.repeat(40), parents: [githubBefore], author: { name: 'Ada', email: 'ada@example.com', date: '2025-12-06T05:46:40.000Z' },
    }))
    expect(client.githubUpdateRef).toHaveBeenCalledWith(config, 'R_1', githubBefore, published, ['writer'])
    expect(await readGithubDrive('v1')).toMatchObject({ hostHead: second, githubHead: published })
    git('reset', '-q', '--hard', first)
  })

  it.each([
    ["Merge branch 'main' of http://host.docker.internal:47892/api/volumes/v1/git", "Merge branch 'main' of https://github.com/o/r\n"],
    ["Merge branch 'dev' of http://host.docker.internal:47892/api/volumes/v1/git into dev", "Merge branch 'dev' of https://github.com/o/r into dev\n"],
    ['Revert "Merge branch \'main\' of http://host.docker.internal:47892/api/volumes/v1/git"', 'Revert "Merge branch \'main\' of https://github.com/o/r"\n'],
    ["Merge branch 'a' of http://host.docker.internal:47892/api/volumes/v1/git; branch 'b' of http://host.docker.internal:47892/api/volumes/v1/git", "Merge branch 'a' of https://github.com/o/r; branch 'b' of https://github.com/o/r\n"],
  ])('names the GitHub repository, not the host\'s git route, in a pulled merge\'s message: %s', async (message, published) => {
    writeFileSync(path.join(dir, 'b.md'), 'beta\n')
    const merge = await commit(message)
    expect(await publishGithubDrive(drive, first, merge)).toBeNull()
    expect(client.githubCreateCommit).toHaveBeenCalledWith(config, expect.objectContaining({ message: published }))
    git('reset', '-q', '--hard', first)
  })

  it('names a push that ends in a pull\'s merge by the agent\'s own commit', async () => {
    git('checkout', '-qb', 'github')
    writeFileSync(path.join(dir, 'c.md'), 'from github\n')
    await commit('from github')
    git('checkout', '-q', 'main')
    writeFileSync(path.join(dir, 'b.md'), 'beta\n')
    await commit('agent edit')
    git('merge', '-q', '--no-ff', 'github', '-m', "Merge branch 'main' of http://host.docker.internal:47892/api/volumes/v1/git")
    expect(await publishGithubDrive(drive, first, await commit())).toBeNull()
    expect(client.githubCreateCommit).toHaveBeenCalledWith(config, expect.objectContaining({ message: 'agent edit\n' }))
    git('reset', '-q', '--hard', first)
    git('branch', '-qD', 'github')
  })

  it('refuses a push with files GitHub must not get, before any GitHub write', async () => {
    // A file GitHub already tracks stays pushable under the root's `*.log`, as git keeps it.
    writeFileSync(path.join(dir, 'tracked.log'), 'old')
    git('add', '-f', 'tracked.log')
    const tracked = await commit('tracked')
    await writeGithubDrive('v1', { hostHead: tracked })
    writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(800_000, 1))
    symlinkSync('a.md', path.join(dir, 'link'))
    git('add', '-f', '.')
    writeFileSync(path.join(dir, 'debug.log'), 'x')
    writeFileSync(path.join(dir, 'scratch.tmp'), 'x')
    writeFileSync(path.join(dir, 'tracked.log'), 'edited')
    git('add', '-f', 'debug.log', 'scratch.tmp', 'tracked.log')
    const held = await commit('held')
    const refusal = await publishGithubDrive(drive, tracked, held)
    expect(refusal).toContain('big.bin (over 700 KB)')
    expect(refusal).toContain('link (links and submodules are not pushed)')
    expect(refusal).toContain('debug.log (ignored by a .gitignore)')
    expect(refusal).toContain('scratch.tmp (ignored by a .gitignore)')
    expect(refusal).not.toContain('tracked.log')
    expect(client.githubCreateBlob).not.toHaveBeenCalled()
    git('reset', '-q', '--hard', first)
  })

  it('refuses, moving nothing, when GitHub builds a folder other than the pushed one', async () => {
    writeFileSync(path.join(dir, 'b.md'), 'beta\n')
    const next = await commit('b')
    client.githubFolderSha.mockResolvedValue('f'.repeat(40))
    expect(await publishGithubDrive(drive, first, next)).toBe('GitHub refused the push: GitHub built a different folder than the push')
    expect(client.githubCreateCommit).not.toHaveBeenCalled()
    expect(client.githubUpdateRef).not.toHaveBeenCalled()
    git('reset', '-q', '--hard', first)
  })

  it('refuses when a push that changed no file moved the drive while this one prepared', async () => {
    writeFileSync(path.join(dir, 'b.md'), 'beta\n')
    const next = await commit('b')
    client.githubRepoNodeId.mockImplementation(async () => {
      await writeGithubDrive('v1', { hostHead: '3'.repeat(40) })
      return 'R_1'
    })
    expect(await publishGithubDrive(drive, first, next)).toBe('the drive moved: run git pull (merge) and push again')
    expect(client.githubUpdateRef).not.toHaveBeenCalled()
    git('reset', '-q', '--hard', first)
  })

  it('refuses when GitHub moved since the copy, and checks GitHub so the next pull brings it', async () => {
    writeFileSync(path.join(dir, 'b.md'), 'beta\n')
    const next = await commit('b')
    client.githubHead.mockResolvedValue('2'.repeat(40))
    expect(await publishGithubDrive(drive, first, next)).toBe('GitHub moved: run git pull (merge) and push again')
    expect(client.githubUpdateRef).not.toHaveBeenCalled()
    expect(check).toHaveBeenCalledWith(drive, true)
    expect(await readGithubDrive('v1')).toMatchObject({ hostHead: first, githubHead: githubBefore })
    git('reset', '-q', '--hard', first)
  })
})
