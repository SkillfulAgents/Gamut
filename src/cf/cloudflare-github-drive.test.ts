// A GitHub drive's real sync (github-sync.ts) over the R2 store: what the task manager object runs.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { GithubMountableVolume } from '@shared/lib/volumes/github-mountable-volume'
import { githubTreeSchema, type GithubVolumeConfig } from '@shared/lib/volumes/github-schema'
import { removeGithubSync } from '@shared/lib/volumes/github-sync'
import { blobSha } from '@shared/lib/volumes/github-sync-state'
import { setGithubSyncStore } from '@shared/lib/volumes/github-sync-store'
import { CloudflareGithubSyncStore } from './cloudflare-github-sync-store'
import { memoryR2Bucket } from './testing/memory-r2-bucket'

const client = vi.hoisted(() => ({ githubHead: vi.fn(), githubTree: vi.fn(), githubTarball: vi.fn(), githubBlob: vi.fn(), githubRepo: vi.fn(), githubCommit: vi.fn() }))
vi.mock('@shared/lib/volumes/github-client', () => client)
vi.mock('@shared/lib/db', () => ({ db: {} }))
vi.mock('@shared/lib/services/agent-service', () => ({ getAgentRecord: async () => null }))
// Workers' FixedLengthStream, which Node lacks: here a pass-through.
vi.stubGlobal('FixedLengthStream', class extends TransformStream<Uint8Array, Uint8Array> {
  constructor(_length: number) {
    super()
  }
})

const config: GithubVolumeConfig = { accountId: 'account', repoId: 123, owner: 'team', repo: 'project', branch: 'main', path: '' }
const COPY = 'github-drives/volume/copy/'
let bucket: ReturnType<typeof memoryR2Bucket>
let fixture: string
let head: string
let remote: Record<string, Buffer>
let commits: string[]

beforeEach(async () => {
  vi.resetAllMocks()
  bucket = memoryR2Bucket()
  setGithubSyncStore((drive) => new CloudflareGithubSyncStore(bucket, drive))
  fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cf-github-drive-')))
  head = 'a'.repeat(40)
  commits = []
  remote = { 'notes.txt': Buffer.from('kept'), 'docs/guide.md': Buffer.from('guide') }
  client.githubHead.mockImplementation(async () => head)
  // No sizes, as a large repository's listing: every copy and pull comes through the archive.
  client.githubTree.mockImplementation(async () => githubTreeSchema.parse({ tree: Object.entries(remote).map(([name, bytes]) => ({ path: name, sha: blobSha(bytes), mode: '100644', type: 'blob' })), truncated: false }).tree)
  client.githubBlob.mockImplementation(async (_config, sha) => Object.values(remote).find((bytes) => blobSha(bytes) === sha))
  client.githubCommit.mockImplementation(async (_config, expected: string, changes: { path: string; contents: Buffer | null }[], headline: string) => {
    if (expected !== head) throw new WorkspaceFileError('not-accessible', `is at ${head} but expected ${expected}`)
    for (const change of changes) {
      if (change.contents) remote[change.path] = change.contents
      else delete remote[change.path]
    }
    commits.push(headline)
    return (head = String(commits.length).padStart(40, 'c'))
  })
  client.githubTarball.mockImplementation(async () => {
    await fs.rm(path.join(fixture, 'team-project-abcdef'), { recursive: true, force: true })
    for (const [name, bytes] of Object.entries(remote)) {
      const target = path.join(fixture, 'team-project-abcdef', name)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, bytes)
    }
    return new Response(new Uint8Array(await tar.c({ cwd: fixture, gzip: true }, ['team-project-abcdef']).concat()))
  })
})

afterEach(async () => {
  await removeGithubSync('volume')
  setGithubSyncStore(null)
  await fs.rm(fixture, { recursive: true, force: true })
})

function drive(Volume = GithubMountableVolume) {
  // No agent: the upload guard, which asks the agent's actor, is not this test's subject.
  const volume = new Volume('volume', 'Project', config, 'volume')
  const text = async (name: string) => new Response(await (await volume.read(name)).stream()).text()
  return { volume, sync: volume.sync, text, write: (name: string, content: string) => volume.write(name, new Blob([content]).stream()) }
}

it('makes the first copy from the archive into R2, and serves it', async () => {
  const { volume, sync, text } = drive()
  await sync.run()

  expect((await volume.list('')).map((entry) => `${entry.kind} ${entry.name}`).sort()).toEqual(['directory docs', 'file notes.txt'])
  expect(await text('docs/guide.md')).toBe('guide')
  expect(bucket.keys().filter((key) => key.startsWith(COPY)).map((key) => key.slice(COPY.length))).toEqual(['', 'docs/', 'docs/guide.md', 'notes.txt'])
  expect(bucket.keys()).toContain('github-drives/volume/sync.json')
  expect(client.githubTarball).toHaveBeenCalledOnce()
})

it('pushes a write, then pulls what GitHub changed, added and deleted', async () => {
  const { volume, sync, text, write } = drive()
  await sync.run()

  await write('notes.txt', 'edited here')
  expect(sync.unpushed).toBe(1)
  await sync.run(true)
  expect([remote['notes.txt'].toString(), commits, sync.unpushed]).toEqual(['edited here', ['Update notes.txt from an agent'], 0])

  remote['docs/guide.md'] = Buffer.from('changed on GitHub')
  remote['added/deep/file.txt'] = Buffer.from('added on GitHub')
  delete remote['notes.txt']
  head = 'b'.repeat(40)
  await sync.run()

  expect(await text('docs/guide.md')).toBe('changed on GitHub')
  expect(await text('added/deep/file.txt')).toBe('added on GitHub')
  await expect(volume.stat('notes.txt')).rejects.toMatchObject({ code: 'not-found' })
  // The pull's stage is gone once it ends.
  expect(bucket.keys().filter((key) => key.startsWith('github-drives/volume/pull/'))).toEqual([])
  expect(sync.attention).toBeNull()
})

it('a new instance of the object finds the copy and the unpushed edit that R2 kept', async () => {
  const first = drive()
  await first.sync.run()
  await first.write('notes.txt', 'edited before the restart')
  // The instance ends: its memory and its push timer go, and R2 keeps what the drive stored.
  first.sync.remove()
  vi.resetModules()

  const { GithubMountableVolume: Restarted } = await import('@shared/lib/volumes/github-mountable-volume')
  const store = await import('@shared/lib/volumes/github-sync-store')
  store.setGithubSyncStore((stored) => new CloudflareGithubSyncStore(bucket, stored))
  const { sync, text } = drive(Restarted as typeof GithubMountableVolume)
  try {
    await sync.ready()
    expect(sync.unpushed).toBe(1)
    expect(await text('notes.txt')).toBe('edited before the restart')
    await sync.run(true)
    expect(remote['notes.txt'].toString()).toBe('edited before the restart')
    expect(client.githubTarball).toHaveBeenCalledOnce()
  } finally {
    sync.remove()
    store.setGithubSyncStore(null)
  }
})
