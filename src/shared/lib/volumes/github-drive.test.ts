// @libsql-must-pass
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { create, WriteEntry } from 'tar/core'
import { perTestDatabase } from '@shared/lib/db/testing/per-test-database'
import { volumeDefinitions } from '@shared/lib/db/schema'
import { setBlobStore } from '@shared/lib/blob-store/blob-store'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { VolumeError } from './volume-error'

const database = perTestDatabase()
const seed = (values: Partial<GithubDriveState>) => writeGithubDrive('v1', { ...INITIAL_GITHUB_DRIVE_STATE, ...values })
vi.mock('@shared/lib/db', () => ({ get db() { return database.db } }))
const { client, at, captureException } = vi.hoisted(() => ({
  client: { githubHeadIfChanged: vi.fn(), githubCommitInfo: vi.fn(), githubTree: vi.fn(), githubTarball: vi.fn(), githubBlob: vi.fn() },
  at: vi.fn(),
  captureException: vi.fn(),
}))
vi.mock('./github-client', () => client)
vi.mock('@shared/lib/error-reporting', () => ({ captureException }))
vi.mock('@shared/lib/background-work', async original => ({ ...await original(), taskManager: () => ({ at }) }))
import { checkGithubDrive, githubDriveDeleteTask, githubDriveHead, importRetryDelay, githubDriveImportTask, importGithubDrive, INITIAL_GITHUB_DRIVE_STATE, readGithubDrive, removeGithubDrive, writeGithubDrive, type GithubDriveState } from './github-drive'
import { decodeCommit } from './git/objects'
import { gitStore } from './git/store'

const memory = new Map<string, Uint8Array>()
setBlobStore({ get: async key => memory.get(key) ?? null, put: async (key, bytes) => { memory.set(key, bytes) }, delete: async key => { memory.delete(key) } })
const config = { accountId: 'a', repoId: 1, owner: 'o', repo: 'r', branch: 'main', path: 'docs' }
const drive = { id: 'v1', config }
const first = '1'.repeat(40)
const second = '2'.repeat(40)
const person = { name: 'Ada', email: 'ada@example.com', date: '2026-12-01T10:00:00Z' }

// The same files in a real git repository, so GitHub's listing and git's own tree SHAs come from git.
const dir = mkdtempSync(path.join(tmpdir(), 'drive-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args]).toString().trim()
git('init', '-q')
mkdirSync(path.join(dir, 'docs/sub'), { recursive: true })
writeFileSync(path.join(dir, 'docs/a.md'), 'alpha\n')
writeFileSync(path.join(dir, 'docs/sub/run.sh'), '#!/bin/sh\n', { mode: 0o755 })
symlinkSync('a.md', path.join(dir, 'docs/link'))
writeFileSync(path.join(dir, 'outside.txt'), 'not in the drive\n')
git('add', '.')
const listing = () => git('ls-tree', '-r', '-t', '-l', git('write-tree')).split('\n').map(line => {
  const [meta, file] = line.split('\t')
  const [mode, type, sha, size] = meta.split(/\s+/)
  return { path: file, mode: type === 'tree' ? '040000' : mode, type, sha, ...(size === '-' ? {} : { size: Number(size) }) }
})
const folderTree = () => git('rev-parse', `${git('write-tree')}:docs`)
const tarball = async () => new Response(await new Response(create({ gzip: true }, [
  new WriteEntry({ path: 'o-r-1/docs/a.md' }, 'alpha\n'),
  new WriteEntry({ path: 'o-r-1/docs/sub/run.sh', mode: 0o755 }, '#!/bin/sh\n'),
  new WriteEntry({ path: 'o-r-1/docs/link', type: 'SymbolicLink', linkpath: 'a.md' }),
  new WriteEntry({ path: 'o-r-1/outside.txt' }, 'not in the drive\n'),
])).arrayBuffer())

describe('GitHub drive copy', () => {
  beforeEach(async () => {
    vi.resetAllMocks()
    memory.clear()
    await database.db.insert(volumeDefinitions).values({ id: 'v1', visibility: 'public', name: 'docs', type: 'github', config: JSON.stringify(config), createdAt: new Date(), updatedAt: new Date() }).run()
  })

  it('copies the drive folder as git stores it, then checks GitHub at most once per interval and imports only what changed', async () => {
    client.githubHeadIfChanged.mockResolvedValueOnce({ sha: first, etag: 'e1' })
    expect(await checkGithubDrive(drive)).toMatchObject({ status: 'preparing', etag: 'e1', hostHead: null })
    expect(at).toHaveBeenCalledOnce()
    client.githubCommitInfo.mockResolvedValue({ tree: { sha: first }, message: 'Add docs', author: person, committer: person })
    client.githubTree.mockResolvedValue(listing())
    client.githubTarball.mockImplementation(tarball)
    await importGithubDrive(drive)
    const row = await checkGithubDrive(drive)
    expect(row).toMatchObject({ status: 'ready', githubHead: first, importing: null })
    const commit = decodeCommit((await gitStore('v1').get(row.hostHead ?? ''))!.body)
    expect(commit).toMatchObject({ tree: folderTree(), parents: [], message: `Add docs\n\nGitHub-Commit: ${first}\n` })
    expect(client.githubHeadIfChanged).toHaveBeenCalledOnce()

    writeFileSync(path.join(dir, 'docs/a.md'), 'beta\n')
    git('add', '.')
    client.githubHeadIfChanged.mockResolvedValueOnce(null).mockResolvedValueOnce({ sha: second, etag: 'e2' })
    expect(await checkGithubDrive(drive, true)).toMatchObject({ githubHead: first, importing: null })
    expect(client.githubHeadIfChanged).toHaveBeenLastCalledWith(config, 'e1')
    await checkGithubDrive(drive, true)
    client.githubTree.mockResolvedValue(listing())
    client.githubBlob.mockResolvedValue(Buffer.from('beta\n'))
    await importGithubDrive(drive)
    const next = await checkGithubDrive(drive)
    expect(decodeCommit((await gitStore('v1').get(next.hostHead ?? ''))!.body)).toMatchObject({ tree: folderTree(), parents: [row.hostHead] })
    expect(client.githubBlob).toHaveBeenCalledOnce()
    expect(client.githubTarball).toHaveBeenCalledOnce()
  })

  it('deletes the drive row, then every object its head reaches', async () => {
    client.githubHeadIfChanged.mockResolvedValueOnce({ sha: first, etag: 'e1' })
    await checkGithubDrive(drive)
    client.githubCommitInfo.mockResolvedValue({ tree: { sha: first }, message: 'Add docs', author: person, committer: person })
    client.githubTree.mockResolvedValue(listing())
    client.githubTarball.mockImplementation(tarball)
    client.githubBlob.mockImplementation(async (_config, sha: string) => execFileSync('git', ['-C', dir, 'cat-file', 'blob', sha]))
    await importGithubDrive(drive)
    expect(memory.size).toBeGreaterThan(0)
    const [deleted] = await database.db.delete(volumeDefinitions).returning({ config: volumeDefinitions.config }).all()
    await removeGithubDrive('v1', deleted.config)
    const [, , spec] = at.mock.calls.at(-1) ?? []
    // A read failing partway leaves every object, so the retry still finds them all.
    const get = memory.get.bind(memory)
    let reads = 0
    vi.spyOn(memory, 'get').mockImplementation(key => { if (++reads === 3) throw new Error('blob store down'); return get(key) })
    await expect(githubDriveDeleteTask.execute(spec.payload)).rejects.toThrow('blob store down')
    vi.mocked(memory.get).mockRestore()
    await githubDriveDeleteTask.execute(spec.payload)
    expect(memory.size).toBe(0)
  })

  it('pauses sync and keeps the copy when GitHub refuses access', async () => {
    client.githubHeadIfChanged.mockRejectedValueOnce(new WorkspaceFileError('not-accessible', 'GitHub refused access.'))
    expect(await checkGithubDrive(drive)).toMatchObject({ status: 'paused', error: 'GitHub refused access.' })
    expect(at).not.toHaveBeenCalled()
  })

  it('copies the next commit when GitHub moves during an import', async () => {
    await seed({ importing: first })
    client.githubCommitInfo.mockImplementation(async () => {
      // A check sees GitHub's next commit while this import runs.
      await writeGithubDrive('v1', { importing: second })
      return { tree: { sha: first }, message: 'Add docs', author: person, committer: person }
    })
    client.githubTree.mockResolvedValue(listing())
    client.githubTarball.mockImplementation(tarball)
    client.githubBlob.mockImplementation(async (_config, sha: string) => execFileSync('git', ['-C', dir, 'cat-file', 'blob', sha]))
    await importGithubDrive(drive)
    // GitHub may have come back to the commit the check last saw: the next check reads the ref whole.
    expect(await readGithubDrive('v1')).toMatchObject({ githubHead: first, importing: second, etag: null })
    expect(at).toHaveBeenCalledOnce()
  })

  it('pauses sync with the reason once an import\'s quick retries run out, keeps retrying, and copies again when GitHub moves', async () => {
    await seed({ etag: 'e1', importing: first })
    client.githubCommitInfo.mockRejectedValue(new Error('tree too large'))
    client.githubTree.mockResolvedValue(listing())
    const job = (attempt: number) => githubDriveImportTask.execute({ volumeId: 'v1' }, { jobId: 'j', executionId: 'x', attempt, signal: new AbortController().signal, now: () => 0 })
    const retry = await job(1)
    expect(retry.kind === 'retry' && retry.at >= 2_500 && retry.at <= 5_000).toBe(true)
    expect(await readGithubDrive('v1')).toMatchObject({ status: 'preparing', error: null })
    expect(captureException).not.toHaveBeenCalled()
    // A check while the retry waits keeps its job, so the retries count up.
    client.githubHeadIfChanged.mockResolvedValueOnce({ sha: first, etag: 'e1' })
    await checkGithubDrive(drive)
    expect(at).not.toHaveBeenCalled()
    await job(5)
    expect(await readGithubDrive('v1')).toMatchObject({ status: 'preparing', error: null })
    expect(await job(6)).toMatchObject({ kind: 'retry' })
    await job(7)
    expect(captureException).toHaveBeenCalledOnce()
    expect(await readGithubDrive('v1')).toMatchObject({
      status: 'paused', error: "Copying GitHub's latest commit failed: tree too large", importing: first,
    })
    // A new error is reported once more; an outage is not.
    client.githubCommitInfo.mockRejectedValue(new Error('blob missing'))
    await job(8)
    client.githubCommitInfo.mockRejectedValue(new VolumeError('GitHub is temporarily unavailable.', 503))
    await job(9)
    expect(captureException).toHaveBeenCalledTimes(2)
    client.githubCommitInfo.mockRejectedValue(new Error('tree too large'))

    client.githubHeadIfChanged.mockResolvedValueOnce({ sha: second, etag: 'e2' })
    expect(await checkGithubDrive(drive, true)).toMatchObject({ status: 'preparing', error: null, importing: second })
    expect(at).toHaveBeenCalledOnce()
  })

  it('pauses at once when GitHub refuses an import, and backs off with jitter', async () => {
    await seed({ etag: 'e1', importing: first })
    client.githubCommitInfo.mockRejectedValue(new WorkspaceFileError('not-accessible', 'GitHub refused access.'))
    const result = await githubDriveImportTask.execute({ volumeId: 'v1' }, { jobId: 'j', executionId: 'x', attempt: 1, signal: new AbortController().signal, now: () => 0 })
    expect(result.kind === 'retry' && result.at >= 2_500 && result.at <= 5_000).toBe(true)
    expect(captureException).not.toHaveBeenCalled()
    // Recording the failure fails too: the job still retries, and that failure is reported.
    const broken = new Error('database is locked')
    vi.spyOn(database.db, 'update').mockImplementationOnce(() => { throw broken })
    expect(await githubDriveImportTask.execute({ volumeId: 'v1' }, { jobId: 'j', executionId: 'x', attempt: 2, signal: new AbortController().signal, now: () => 0 })).toMatchObject({ kind: 'retry' })
    expect(captureException).toHaveBeenCalledExactlyOnceWith(new Error('Pausing a failed GitHub import failed: Error'), expect.anything())
    expect(await readGithubDrive('v1')).toMatchObject({ status: 'paused', error: "Copying GitHub's latest commit failed: GitHub refused access." })
    // A drive that cannot even be read is reported once its quick retries run out.
    const unreadable = new Error('disk I/O error')
    const select = vi.spyOn(database.db, 'select').mockImplementation(() => { throw unreadable })
    expect(await githubDriveImportTask.execute({ volumeId: 'v1' }, { jobId: 'j', executionId: 'x', attempt: 6, signal: new AbortController().signal, now: () => 0 })).toMatchObject({ kind: 'retry' })
    select.mockRestore()
    expect(captureException).toHaveBeenLastCalledWith(unreadable, expect.anything())
    expect([importRetryDelay(1, () => 0), importRetryDelay(2, () => 1), importRetryDelay(20, () => 1)]).toEqual([2_500, 10_000, 900_000])
  })

  it('answers a pull with the commit an import in progress lands, so a pull after a refused push brings it', async () => {
    await seed({ hostHead: first, githubHead: first, importing: second, checkedAt: Date.now(), status: 'ready' })
    const head = githubDriveHead(drive, 5_000)
    setTimeout(() => void writeGithubDrive('v1', { hostHead: second, githubHead: second, importing: null }), 300)
    expect(await head).toBe(second)
    expect(client.githubHeadIfChanged).not.toHaveBeenCalled()
  })

  it('serves the copy as it is while GitHub is busy or down', async () => {
    client.githubHeadIfChanged.mockRejectedValueOnce(new VolumeError('GitHub is temporarily unavailable.', 503))
    expect(await checkGithubDrive(drive)).toMatchObject({ status: 'preparing', error: null })
  })
})
