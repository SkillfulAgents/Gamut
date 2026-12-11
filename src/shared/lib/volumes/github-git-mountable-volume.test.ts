import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { GithubTreeEntry } from './github-schema'

const client = vi.hoisted(() => ({
  githubHead: vi.fn(async () => 'a'.repeat(40)),
  githubTree: vi.fn<() => Promise<GithubTreeEntry[]>>(),
  githubBlob: vi.fn(async () => Buffer.from('hello world')),
  githubRepo: vi.fn(async () => ({ id: 7, name: 'handbook', owner: { login: 'acme' } })),
  githubFolder: vi.fn(async () => []),
  requireGithubAccount: vi.fn(async () => {}),
}))
vi.mock('./github-client', () => client)
vi.mock('./github-drive-token', async importOriginal => ({ ...await importOriginal<typeof import('./github-drive-token')>(), githubDriveToken: vi.fn(async () => 'ghs_test') }))

const { forgetGithubGitListing, GithubGitMountableVolume } = await import('./github-git-mountable-volume')
const { instantiateVolume, removeVolume } = await import('./volume-factory')

const sha = (n: number) => String(n).repeat(40).slice(0, 40)
const entry = (path: string, type: GithubTreeEntry['type'] = 'blob', size = 3): GithubTreeEntry => ({ path, sha: sha(path.length % 10), mode: '100644', type, size })
const config = { accountId: 'a1', repoId: 7, owner: 'acme', repo: 'handbook', branch: 'main', path: 'docs' }
let next = 0
const drive = (path = 'docs') => new GithubGitMountableVolume(`m${++next}`, 'handbook', { ...config, path })

beforeEach(() => {
  // A folder drive's tree carries the files beside each folder above it, as githubTree returns them.
  client.githubTree.mockResolvedValue([entry('README.md'), entry('src', 'tree'), entry('docs', 'tree'), entry('docs/a.md', 'blob', 11),
    entry('docs/guides', 'tree'), entry('docs/guides/b.md'), entry('docs/vendor', 'commit'), { ...entry('docs/link.md'), mode: '120000' }])
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('GithubGitMountableVolume', () => {

  it("reaches a renamed or moved repository by its id once GitHub redirected or refused the saved name", async () => {
    const volume = drive()
    expect((await volume.gitRemote()).url).toBe('https://github.com/acme/handbook.git')
    expect(client.githubRepo).not.toHaveBeenCalled()
    client.githubRepo.mockResolvedValueOnce({ id: 7, name: 'manual', owner: { login: 'acme-docs' } })
    volume.forgetGitRemote()
    expect((await volume.gitRemote()).url).toBe('https://github.com/acme-docs/manual.git')
    expect((await drive().gitRemote()).url).toBe('https://github.com/acme-docs/manual.git')
    expect(client.githubRepo).toHaveBeenCalledOnce()
  })
  it('names its own source in its note, says the folder is a view, and forbids force-pushing', () => {
    const git = drive()
    expect(git.sourceLabel.startsWith('GitHub · ')).toBe(true)
    expect(git.agentNote.startsWith('Drives whose source starts with "GitHub" are git clones')).toBe(true)
    expect(git.agentNote).toMatch(/Never force-push/)
    expect(git.agentNote).toMatch(/view, not a boundary/)
    expect(git.git).toEqual({ branch: 'main', path: 'docs' })
  })

  it("lists the drive's folder by names relative to it, a whole-repository drive from the top, and no symlinks", async () => {
    const volume = drive()
    expect((await volume.list('')).map(e => [e.name, e.kind])).toEqual([['a.md', 'file'], ['guides', 'directory']])
    expect((await volume.list('guides')).map(e => e.name)).toEqual(['b.md'])
    await expect(volume.stat('README.md')).rejects.toMatchObject({ code: 'not-found' })
    await expect(volume.read('link.md')).rejects.toMatchObject({ code: 'not-found' })
    await expect(volume.read('../README.md')).rejects.toBeInstanceOf(WorkspaceFileError)
    expect((await drive('').list('')).map(e => e.name)).toEqual(['README.md', 'src', 'docs'])
  })

  it('reads a file from its blob, honoring a byte range', async () => {
    const file = await drive().read('a.md')
    expect(file.size).toBe(11)
    expect(await new Response(await file.stream({ start: 6, end: 10 })).text()).toBe('world')
  })

  it('asks GitHub once per 30 seconds for the same drive, health checks included, again once the drive is removed, and again after a failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const volume = drive()
    expect(await volume.health()).toMatchObject({ kind: 'directory' })
    await volume.list('')
    await volume.stat('a.md')
    expect(client.githubTree).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() + 30_001)
    await volume.list('')
    expect(client.githubTree).toHaveBeenCalledTimes(2)
    await removeVolume('github', volume.id)
    client.githubHead.mockRejectedValueOnce(new Error('offline'))
    await expect(volume.health()).rejects.toThrow('offline')
    await volume.health()
    expect(client.githubTree).toHaveBeenCalledTimes(3)
  })

  it('shares a listing in progress, and does not cache one a push made stale', async () => {
    let land = (_: GithubTreeEntry[]) => {}
    client.githubTree.mockImplementationOnce(() => new Promise(resolve => { land = resolve }))
    const volume = drive()
    const reads = [volume.stat('old.md'), volume.stat('old.md')]
    await vi.waitFor(() => expect(client.githubTree).toHaveBeenCalledTimes(1))
    await forgetGithubGitListing(volume.id)
    land([entry('docs', 'tree'), entry('docs/old.md')])
    expect((await Promise.all(reads)).map(found => found.kind)).toEqual(['file', 'file'])
    expect((await volume.list('')).map(e => e.name)).toEqual(['a.md', 'guides'])
  })

    it('refuses host writes: the branch changes only through git', async () => {
    const volume = drive()
    for (const change of [volume.write(), volume.delete(), volume.mkdir(), volume.move()]) {
      await expect(change).rejects.toMatchObject({ code: 'not-accessible' })
    }
  })

})

describe('a drive the host used to copy', () => {
  let data: string
  const copy = () => path.join(data, 'volumes', 'v1')
  const row = () => ({ id: 'm1', name: 'handbook', type: 'github' as const, config, volumeId: 'v1' })
  const note = '"/mounts/handbook": Changes saved before this drive moved to git may not have reached GitHub. Tell the person, so they can check GitHub and redo what is missing.'
  beforeEach(() => {
    data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'github-old-copy-')))
    vi.stubEnv('SUPERAGENT_DATA_DIR', data)
  })
  afterEach(() => { fs.rmSync(data, { recursive: true, force: true }) })
  const oldCopy = (edits: object | string) => {
    fs.mkdirSync(path.join(copy(), 'copy'), { recursive: true })
    fs.writeFileSync(path.join(copy(), 'edits.json'), typeof edits === 'string' ? edits : JSON.stringify({ version: 1, unpushed: {}, held: {}, stopped: null, ignores: [], links: [], ...edits }))
  }

  it('tells the agent about changes the old copy had not pushed, held or could not place, and leaves the copy until the drive is deleted', async () => {
    for (const edits of [{ unpushed: { 'a.md': {} } }, { held: { 'a.md': { reason: 'conflict markers to resolve' } } }, { blocked: { 'a.md': 'a folder is in the way' } }]) {
      oldCopy(edits)
      expect(instantiateVolume(row())!.driveNote).toBe(note)
    }
    fs.writeFileSync(path.join(copy(), 'copy', 'a.md'), 'edit')
    const before = fs.readFileSync(path.join(copy(), 'edits.json'), 'utf8')
    const volume = instantiateVolume(row())!
    await volume.health()
    expect(volume.driveNote).toBe(note)
    expect(fs.readFileSync(path.join(copy(), 'edits.json'), 'utf8')).toBe(before)
    expect(fs.readFileSync(path.join(copy(), 'copy', 'a.md'), 'utf8')).toBe('edit')
    expect(client.githubTree).toHaveBeenCalledTimes(1)
    await removeVolume('github', 'v1')
    expect(fs.existsSync(copy())).toBe(false)
  })

  it('counts each file a delete of the drive would lose for the delete dialog, and tells the agent unless the copy is clean or missing', async () => {
    const { volumeSummary } = await import('./volume-health')
    const stored = { id: 'v1', name: 'handbook', type: 'github' as const, config }
    // An unreadable edits.json gives no count to show, but may hold changes.
    const cases: [string, object | string | null, number | null, string | null][] = [
      ['missing', null, null, null],
      ['changes', { unpushed: { 'a.md': {}, 'b.md': {} }, held: { 'a.md': { reason: 'conflict markers to resolve' } }, blocked: { 'c.md': 'a folder is in the way' } }, 3, note],
      ['clean', {}, null, null],
      ['unreadable', '{', null, note],
    ]
    for (const [copyCase, edits, unsynced, said] of cases) {
      if (edits !== null) oldCopy(edits)
      expect(volumeSummary(stored).attention ?? null, copyCase).toEqual(unsynced === null ? null : { unsynced })
      expect(instantiateVolume(row())!.driveNote, copyCase).toBe(said)
    }
  })

})
