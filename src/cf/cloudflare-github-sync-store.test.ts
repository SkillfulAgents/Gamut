import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { blobSha } from '@shared/lib/volumes/github-sync-state'
import { VolumePreparingError } from '@shared/lib/volumes/volume-error'
import { CloudflareGithubSyncStore } from './cloudflare-github-sync-store'
import { memoryR2Bucket } from './testing/memory-r2-bucket'

// Workers' FixedLengthStream, which Node lacks: here a pass-through.
vi.stubGlobal('FixedLengthStream', class extends TransformStream<Uint8Array, Uint8Array> {
  constructor(_length: number) {
    super()
  }
})

const ROOT = 'github-drives/drive-1/'
const body = (text: string) => new Blob([text]).stream()
let bucket: ReturnType<typeof memoryR2Bucket>
let store: CloudflareGithubSyncStore

async function text(name: string, range?: { start: number; end: number }): Promise<string> {
  return new Response(await (await store.copy.read(name)).stream(range)).text()
}

beforeEach(async () => {
  bucket = memoryR2Bucket()
  store = new CloudflareGithubSyncStore(bucket, { id: 'drive-1' })
  await store.makeFolder('copy', '')
  await store.open(() => {})
})

describe('the sync records', () => {
  it('reads none as empty, and gives back what was saved', async () => {
    expect(await store.loadState()).toEqual({ version: 1, base: null, files: {} })
    expect((await store.loadEdits()).unpushed).toEqual({})
    expect(await store.loadTrees()).toEqual(new Map())

    const state = { version: 1 as const, base: 'a'.repeat(40), files: { 'notes.txt': { sha: 'b'.repeat(40), mode: '100644' } } }
    await store.saveState(state)
    expect(await new CloudflareGithubSyncStore(bucket, { id: 'drive-1' }).loadState()).toEqual(state)
  })

  it('refuses to load unreadable edits instead of forgetting them, and takes unreadable trees for none', async () => {
    await bucket.put(`${ROOT}edits.json`, '{"version":1,')
    await bucket.put(`${ROOT}trees.json`, 'not json')
    await expect(store.loadEdits()).rejects.toThrow()
    expect(await store.loadTrees()).toEqual(new Map())
  })
})

describe('the drive as a whole', () => {
  it('has no copy to mount until one was opened, and reports whether a copy is there', async () => {
    const fresh = new CloudflareGithubSyncStore(memoryR2Bucket(), { id: 'drive-2' })
    expect(() => fresh.copy).toThrow(VolumePreparingError)
    expect(await fresh.open(() => {})).toEqual({ copied: false, caseInsensitive: false })
    expect(await new CloudflareGithubSyncStore(bucket, { id: 'drive-1' }).open(() => {})).toEqual({ copied: true, caseInsensitive: false })
  })

  it('reset drops the pull stage and the kept versions, and keeps the copy and the records', async () => {
    await store.copy.write('notes.txt', body('kept'))
    await store.saveEdits(await store.loadEdits())
    await store.makeFolder('pull', 'docs')
    await store.write('pull', 'docs/a.md', Buffer.from('staged'))
    await store.keepVersion('abc', Buffer.from('version'))

    await store.reset()
    expect(bucket.keys()).toEqual([`${ROOT}copy/`, `${ROOT}copy/notes.txt`, `${ROOT}edits.json`])
    expect(await store.version('abc')).toBeNull()

    await store.remove()
    expect(bucket.keys()).toEqual([])
  })

  it('keeps one drive apart from another', async () => {
    const other = new CloudflareGithubSyncStore(bucket, { id: 'drive-10' })
    await other.makeFolder('copy', '')
    await store.remove()
    expect(bucket.keys()).toEqual(['github-drives/drive-10/copy/'])
    expect(() => new CloudflareGithubSyncStore(bucket, { id: '../drive-1' })).toThrow('Invalid GitHub drive id')
  })
})

describe("the copy, as the drive's mounts use it", () => {
  it('writes, reads whole and by range, lists and stats files and folders', async () => {
    await store.copy.mkdir('docs')
    await store.copy.write('docs/guide.md', body('hello world'))
    await store.copy.write('notes.txt', body(''))

    expect(await text('docs/guide.md')).toBe('hello world')
    expect(await text('docs/guide.md', { start: 6, end: 10 })).toBe('world')
    expect((await store.copy.read('notes.txt')).size).toBe(0)
    expect((await store.copy.list('')).map(({ name, kind, size }) => ({ name, kind, size }))).toEqual([
      { name: 'notes.txt', kind: 'file', size: 0 },
      { name: 'docs', kind: 'directory', size: 0 },
    ])
    expect(await store.copy.stat('docs/guide.md')).toMatchObject({ name: 'guide.md', kind: 'file', size: 11 })
    expect(await store.copy.stat('')).toMatchObject({ name: '', kind: 'directory' })
    expect((await store.copy.stat('docs')).mtimeMs).toBeGreaterThan(0)
  })

  it('stores an upload longer than one part in parts, byte for byte', async () => {
    const bytes = Uint8Array.from({ length: 8 * 1024 * 1024 + 5 }, (_, i) => i % 251)
    const chunks = [bytes.subarray(0, 3_000_000), bytes.subarray(3_000_000, 8_500_000), bytes.subarray(8_500_000)]
    await store.copy.write('big.bin', new ReadableStream({ pull: (controller) => (chunks.length ? controller.enqueue(chunks.shift()!) : controller.close()) }))

    const stored = new Uint8Array(await new Response(await (await store.copy.read('big.bin')).stream()).arrayBuffer())
    expect(stored.byteLength).toBe(bytes.byteLength)
    expect(Buffer.from(stored).equals(Buffer.from(bytes))).toBe(true)
  })

  it('answers a missing or mistaken path as a folder on a disk does', async () => {
    await store.copy.mkdir('docs')
    await store.copy.write('docs/guide.md', body('one'))

    await expect(store.copy.stat('nothing')).rejects.toMatchObject({ code: 'not-found' })
    await expect(store.copy.list('nothing')).rejects.toMatchObject({ code: 'not-found' })
    await expect(store.copy.list('docs/guide.md')).rejects.toMatchObject({ code: 'not-a-directory' })
    await expect(store.copy.read('docs')).rejects.toMatchObject({ code: 'not-a-file' })
    await expect(store.copy.write('nothing/a.txt', body('x'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(store.copy.write('docs/guide.md/a.txt', body('x'))).rejects.toMatchObject({ code: 'not-found' })
    await expect(store.copy.write('docs', body('x'))).rejects.toMatchObject({ code: 'not-a-file' })
    await expect(store.copy.write('', body('x'))).rejects.toMatchObject({ code: 'invalid-path' })
    await expect(store.copy.mkdir('docs')).rejects.toMatchObject({ code: 'already-exists' })
    await expect(store.copy.mkdir('docs/guide.md')).rejects.toMatchObject({ code: 'already-exists' })
    await expect(store.copy.mkdir('nothing/deep')).rejects.toMatchObject({ code: 'not-found' })
    await expect(store.copy.delete('docs')).rejects.toMatchObject({ code: 'not-empty' })
    await expect(store.copy.delete('nothing')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('deletes a file, and a folder once it is empty: an emptied folder stays until then', async () => {
    await store.copy.mkdir('docs')
    await store.copy.write('docs/guide.md', body('one'))
    await store.copy.delete('docs/guide.md')
    expect(await store.copy.list('docs')).toEqual([])
    await store.copy.delete('docs')
    await expect(store.copy.stat('docs')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('moves a file onto another, and a folder with everything in it', async () => {
    await store.copy.write('draft.txt', body('new'))
    await store.copy.write('saved.txt', body('old'))
    await store.copy.move('draft.txt', 'saved.txt')
    expect(await text('saved.txt')).toBe('new')
    await expect(store.copy.stat('draft.txt')).rejects.toMatchObject({ code: 'not-found' })

    await store.copy.mkdir('docs')
    await store.copy.mkdir('docs/deep')
    await store.copy.write('docs/deep/guide.md', body('guide'))
    await store.copy.move('docs', 'manual')
    expect(await text('manual/deep/guide.md')).toBe('guide')
    expect((await store.copy.list('manual')).map((entry) => entry.name)).toEqual(['deep'])
    await expect(store.copy.stat('docs')).rejects.toMatchObject({ code: 'not-found' })
  })

  it('refuses a move it cannot make', async () => {
    await store.copy.mkdir('docs')
    await store.copy.mkdir('full')
    await store.copy.write('full/a.txt', body('a'))
    await store.copy.write('notes.txt', body('notes'))

    await expect(store.copy.move('nothing', 'there')).rejects.toMatchObject({ code: 'not-found' })
    await expect(store.copy.move('notes.txt', 'nothing/notes.txt')).rejects.toMatchObject({ code: 'not-a-directory' })
    await expect(store.copy.move('notes.txt', 'docs')).rejects.toMatchObject({ code: 'already-exists' })
    await expect(store.copy.move('docs', 'notes.txt')).rejects.toMatchObject({ code: 'already-exists' })
    await expect(store.copy.move('docs', 'full')).rejects.toMatchObject({ code: 'not-empty' })
    await expect(store.copy.move('full', 'full/inside')).rejects.toMatchObject({ code: 'invalid-path' })
    expect(await text('notes.txt')).toBe('notes')
  })
})

describe("the trees, as the sync's own steps use them", () => {
  it("reads a file and its Git blob SHA, and answers a missing one with Node's code", async () => {
    await store.write('copy', 'notes.txt', Buffer.from('kept'))
    await store.makeFolder('copy', 'docs')

    expect(await store.read('copy', 'notes.txt')).toEqual(Buffer.from('kept'))
    expect(await store.sha('copy', 'notes.txt')).toBe(blobSha(Buffer.from('kept')))
    await expect(store.read('copy', 'nothing')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(store.sha('copy', 'nothing')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(store.read('copy', 'docs')).rejects.toMatchObject({ code: 'EISDIR' })
    await expect(store.entry('nothing')).rejects.toMatchObject({ code: 'ENOENT' })
    expect([await store.entry('notes.txt'), await store.entry('docs')]).toEqual([{ folder: false, size: 4 }, { folder: true, size: 0 }])
  })

  it('makes a folder and those above it, unless a file is in the way', async () => {
    await store.makeFolder('copy', 'a/b/c')
    expect((await store.copy.stat('a/b')).kind).toBe('directory')
    await store.write('copy', 'a/file', Buffer.from('x'))
    await expect(store.makeFolder('copy', 'a/file/deeper')).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(store.makeFolder('copy', 'a/file')).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('lists and removes what a pull changes', async () => {
    await store.makeFolder('copy', 'docs/deep')
    await store.write('copy', 'docs/a.md', Buffer.from('a'))
    await store.write('copy', 'docs/deep/b.md', Buffer.from('b'))

    expect((await store.names('docs')).sort()).toEqual(['a.md', 'deep'])
    expect((await store.filesUnder('docs')).sort()).toEqual(['docs/a.md', 'docs/deep/b.md'])
    await expect(store.removeFolder('docs/deep')).rejects.toMatchObject({ code: 'ENOTEMPTY' })
    await expect(store.removeFolder('docs/nothing')).rejects.toMatchObject({ code: 'ENOENT' })
    await store.removeFile('docs/deep/b.md')
    await store.removeFolder('docs/deep')
    expect(await store.names('docs')).toEqual(['a.md'])
  })

  it('places a staged file onto the copy, replacing a file there and refusing a folder there', async () => {
    await store.write('copy', 'notes.txt', Buffer.from('old'))
    await store.makeFolder('copy', 'docs')
    await store.makeFolder('pull', '')
    await store.write('pull', 'notes.txt', Buffer.from('from GitHub'))
    await store.write('pull', 'docs', Buffer.from('a file on GitHub'))

    await store.place('notes.txt')
    expect(await store.read('copy', 'notes.txt')).toEqual(Buffer.from('from GitHub'))
    await expect(store.read('pull', 'notes.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(store.place('docs')).rejects.toMatchObject({ code: 'EISDIR' })

    await store.clear('pull')
    expect(bucket.keys().filter((key) => key.startsWith(`${ROOT}pull/`))).toEqual([])
  })

  it('unpacks the files an archive holds that the sync keeps, each without its first parts', async () => {
    const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cf-github-store-')))
    try {
      const files: Record<string, string> = { 'docs/guide.md': 'guide', 'docs/deep/more.md': 'more', 'README.md': 'readme', 'skipped.txt': 'no' }
      for (const [name, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(fixture, 'team-project-abcdef', name)), { recursive: true })
        await fs.writeFile(path.join(fixture, 'team-project-abcdef', name), content)
      }
      const archive = new Uint8Array(await tar.c({ cwd: fixture, gzip: true }, ['team-project-abcdef']).concat())
      const seen: Array<[string, boolean]> = []

      await store.makeFolder('pull', '')
      await store.extract('pull', new Response(archive).body as never, 1, (name, file) => {
        seen.push([name, file])
        return file && !name.endsWith('skipped.txt')
      })

      expect(bucket.keys().filter((key) => key.startsWith(`${ROOT}pull/`)).map((key) => key.slice(`${ROOT}pull/`.length))).toEqual(
        ['', 'README.md', 'docs/', 'docs/deep/', 'docs/deep/more.md', 'docs/guide.md'],
      )
      expect(await store.read('pull', 'docs/deep/more.md')).toEqual(Buffer.from('more'))
      expect(seen).toContainEqual(['team-project-abcdef/docs/guide.md', true])
      expect(seen.some(([, file]) => !file)).toBe(true)
    } finally {
      await fs.rm(fixture, { recursive: true, force: true })
    }
  })
})
