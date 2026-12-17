import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import { describe, expect, it, vi } from 'vitest'
import type { DiskFs } from '@shared/lib/volumes/github-disk'
import { blobSha, fileBlobSha } from '@shared/lib/volumes/github-sync-state'
import { memorySql } from '../testing/memory-sql'
import { GithubObjectDisk } from './github-object-disk'

const ROOT = '/drive'
const disk = (sql = memorySql()) => new GithubObjectDisk(sql, ROOT)
const stream = (bytes: Uint8Array) => new Response(new Uint8Array(bytes)).body as ReadableStream<Uint8Array<ArrayBuffer>>

/** What a call answers, or the code it fails with. */
async function outcome(run: () => Promise<unknown>): Promise<unknown> {
  try { const value = await run(); return Buffer.isBuffer(value) ? value.toString() : value ?? null } catch (error) { return (error as NodeJS.ErrnoException).code }
}

describe('GithubObjectDisk', () => {
  it('answers each filesystem call as this machine does, errors included', async () => {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'object-disk-')))
    const calls: ((disk: DiskFs, at: (name: string) => string) => Promise<unknown>)[] = [
      (d, at) => d.mkdir(at('a/b/c'), { recursive: true }).then(() => null),
      (d, at) => d.mkdir(at('a/b')),
      (d, at) => d.mkdir(at('missing/b')),
      (d, at) => d.writeFile(at('a/file'), 'one'),
      (d, at) => d.writeFile(at('a/file/below'), 'x'),
      (d, at) => d.writeFile(at('missing/file'), 'x'),
      (d, at) => d.writeFile(at('a/b'), 'x'),
      (d, at) => d.mkdir(at('a/file/deep'), { recursive: true }),
      (d, at) => d.mkdir(at('a/file'), { recursive: true }),
      (d, at) => d.readFile(at('a/file')),
      (d, at) => d.readFile(at('a/b')),
      (d, at) => d.readFile(at('a/file/below')),
      (d, at) => d.lstat(at('a/file')).then(stat => [stat.size, stat.isDirectory(), stat.isSymbolicLink()]),
      (d, at) => d.lstat(at('a/file/below')),
      (d, at) => d.lstat(at('nothing')),
      (d, at) => d.readdir(at('a')).then(names => names.sort()),
      (d, at) => d.readdir(at('a/file')),
      (d, at) => d.readdir(at('nothing')),
      (d, at) => d.rmdir(at('a')),
      (d, at) => d.rmdir(at('a/file')),
      (d, at) => d.writeFile(at('a-b'), 'sorts beside a/'),
      (d, at) => d.writeFile(at('a/b/c/deep'), 'deep'),
      (d, at) => d.rename(at('a'), at('a/b/inside')),
      (d, at) => d.rename(at('a'), at('a-b')),
      (d, at) => d.rename(at('a-b'), at('a')),
      (d, at) => d.rename(at('a'), at('nothing/there')),
      (d, at) => d.rename(at('nothing'), at('b')),
      (d, at) => d.rename(at('a'), at('é%_')),
      (d, at) => d.readFile(at('é%_/b/c/deep')),
      (d, at) => d.readFile(at('a-b')),
      (d, at) => d.rename(at('a-b'), at('é%_/file')),
      (d, at) => d.readFile(at('é%_/file')),
      (d, at) => d.readdir(at(''), { recursive: true, withFileTypes: true }).then(found => found.map(entry => path.join(entry.parentPath, entry.name).slice(at('').length)).sort()),
      (d, at) => d.unlink(at('nothing')),
      (d, at) => d.rm(at('nothing')),
      (d, at) => d.rm(at('nothing'), { force: true }),
      (d, at) => d.unlink(at('é%_/file')),
      (d, at) => d.rm(at('é%_'), { recursive: true }),
      (d, at) => d.readdir(at('')),
    ]
    const object = disk().fs
    try {
      for (const [step, call] of calls.entries()) {
        expect([step, await outcome(() => call(object, name => path.join(ROOT, name)))]).toEqual([step, await outcome(() => call(fs as DiskFs, name => path.join(folder, name)))])
      }
    } finally { await fs.rm(folder, { recursive: true, force: true }) }
  })

  it('serves exact ranges across parts, and a reader keeps the bytes it opened when the file is replaced or removed', async () => {
    const sql = memorySql()
    const object = disk(sql)
    const bytes = Buffer.alloc(2_500_000, Buffer.from('0123456789abcdefg'))
    await object.fs.mkdir(`${ROOT}/copy`)
    const volume = object.volume('volume', 'Drive', `${ROOT}/copy`)
    await volume.write('big', stream(bytes))
    const read = async (range?: { start: number; end: number }) => Buffer.from(await new Response(await (await volume.read('big')).stream(range)).arrayBuffer())
    expect((await read()).equals(bytes)).toBe(true)
    for (const range of [{ start: 999_999, end: 1_000_000 }, { start: 10, end: 2_100_000 }, { start: 2_499_999, end: 2_499_999 }]) {
      expect((await read(range)).equals(bytes.subarray(range.start, range.end + 1))).toBe(true)
    }
    const opened = await volume.read('big')
    const reader = (await opened.stream()).getReader()
    const first = await reader.read()
    await volume.write('big', stream(Buffer.from('new')))
    await volume.delete('big')
    const parts = [Buffer.from(first.value!)]
    for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(Buffer.from(next.value))
    expect(Buffer.concat(parts).equals(bytes)).toBe(true)
    expect(sql.exec('SELECT id FROM content').toArray()).toEqual([])
    const unread = await volume.write('small', stream(Buffer.from('x'))).then(() => volume.read('small'))
    await volume.delete('small')
    await unread.close()
    expect(sql.exec('SELECT id FROM content').toArray()).toEqual([])
  })

  it('keeps files and records for the next instance, and drops what an unfinished upload left', async () => {
    const sql = memorySql()
    const before = disk(sql)
    await before.writeText(`${ROOT}/sync.json`, '{}')
    const served = before.records.open<(string | null)[]>('served', 'mount')
    served.set('a', ['1', null]).set('b', ['2'])
    served.delete('b')
    before.records.open('served', 'other').set('a', ['3'])
    sql.exec('INSERT INTO content (id, part, bytes) VALUES (90, 0, ?)', new ArrayBuffer(4))
    const after = disk(sql)
    expect(sql.exec('SELECT id FROM content WHERE id = 90').toArray()).toEqual([])
    expect(String(await after.fs.readFile(`${ROOT}/sync.json`))).toBe('{}')
    const loaded = after.records.load('served')
    expect([...loaded].map(([mount, records]) => [mount, [...records]])).toEqual([['mount', [['a', ['1', null]]]], ['other', [['a', ['3']]]]])
    loaded.get('mount')!.clear()
    expect([...disk(sql).records.load('served').keys()]).toEqual(['other'])
  })

  describe('a file listed before its bytes are here', () => {
    const bytes = Buffer.alloc(1_500_000, 'on demand ')
    const files = { 'big.bin': { sha: blobSha(bytes), mode: '100644', size: bytes.length }, 'deep/copy.bin': { sha: blobSha(bytes), mode: '100755', size: bytes.length } }
    const listed = (sql = memorySql()) => {
      const object = disk(sql)
      const fetch = vi.fn(async (_sha: string) => stream(bytes) as ReadableStream<Uint8Array>)
      object.onDemand.fetch = fetch
      if (!sql.exec('SELECT 1 FROM entry').toArray().length) object.onDemand.list(`${ROOT}/copy`, files)
      return { object, fetch, volume: object.volume('volume', 'Drive', `${ROOT}/copy`) }
    }
    const text = async (volume: ReturnType<typeof listed>['volume'], path: string) => Buffer.from(await new Response(await (await volume.read(path)).stream()).arrayBuffer())

    it('is listed, moved and deleted without them, then fetched once for all its readers and kept', async () => {
      const sql = memorySql()
      const { object, fetch, volume } = listed(sql)
      expect(await volume.list('')).toMatchObject([{ name: 'big.bin', size: bytes.length }, { name: 'deep', kind: 'directory' }])
      expect((await object.fs.stat(`${ROOT}/copy/deep/copy.bin`)).mode).toBe(0o100755)
      expect(await fileBlobSha(object, `${ROOT}/copy/big.bin`)).toBe(blobSha(bytes))
      await volume.move('deep', 'moved')
      await volume.delete('big.bin')
      expect(fetch).not.toHaveBeenCalled()
      const read = await Promise.all([1, 2, 3].map(() => text(volume, 'moved/copy.bin')))
      expect(read.every(got => got.equals(bytes))).toBe(true)
      expect(fetch).toHaveBeenCalledExactlyOnceWith(blobSha(bytes))
      const next = listed(sql)
      expect((await text(next.volume, 'moved/copy.bin')).equals(bytes)).toBe(true)
      expect(next.fetch).not.toHaveBeenCalled()
    })

    it('keeps a write or a rename made while the bytes are on their way, and nothing of bytes no file wants', async () => {
      const sql = memorySql()
      const { object, volume } = listed(sql)
      let arrive = () => {}
      object.onDemand.fetch = async () => { await new Promise<void>(resolve => { arrive = resolve }); return stream(bytes) }
      const reading = text(volume, 'big.bin')
      await vi.waitFor(() => expect(String(arrive)).not.toBe('() => {}'))
      await volume.write('big.bin', stream(Buffer.from('new')))
      arrive()
      expect(String(await reading)).toBe('new')
      expect(sql.exec('SELECT DISTINCT id FROM content').toArray()).toHaveLength(1)
      const moving = object.onDemand.arrived(`${ROOT}/copy/deep/copy.bin`).catch((error: { code?: string }) => error.code)
      await volume.move('deep/copy.bin', 'renamed.bin')
      arrive()
      expect(await moving).toBe('ENOENT')
      object.onDemand.fetch = async () => { throw new Error('already here') }
      expect((await text(volume, 'renamed.bin')).equals(bytes)).toBe(true)
    })

    it('refuses bytes that are not the file’s, and asks again on the next read', async () => {
      const sql = memorySql()
      const { object, fetch, volume } = listed(sql)
      object.onDemand.fetch = async () => stream(Buffer.from('something else'))
      await expect(volume.read('big.bin')).rejects.toMatchObject({ status: 503 })
      expect(sql.exec('SELECT id FROM content').toArray()).toEqual([])
      object.onDemand.fetch = fetch
      expect((await text(volume, 'big.bin')).equals(bytes)).toBe(true)
    })

    it('defers a large download, and any download that took the isolate down twice', async () => {
      const sql = memorySql()
      expect([disk(sql).onDemand.defers(250_000_000), disk(sql).onDemand.defers(250_000_001)]).toEqual([false, true])
      await expect(disk(sql).onDemand.downloading(async () => { throw new Error('offline') })).rejects.toThrow('offline')
      for (const deferred of [false, true]) {
        // The isolate ends under it: nothing after the download runs.
        void disk(sql).onDemand.downloading(() => new Promise(() => {}))
        expect(disk(sql).onDemand.defers(1)).toBe(deferred)
      }
      disk(sql).onDemand.list(`${ROOT}/copy`, files)
      expect(disk(sql).onDemand.defers(1)).toBe(false)
    })
  })

  it('unpacks an archive below its stripped folders, and fails on one that was cut off', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'object-disk-tar-'))
    const long = `${'long-name-'.repeat(15)}.txt`
    const files: Record<string, Buffer> = { 'in/a.txt': Buffer.from('a'), [`in/deep/${long}`]: Buffer.alloc(1_200_000, 7), 'in/empty': Buffer.alloc(0), 'out/b': Buffer.from('b') }
    try {
      for (const [name, bytes] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(folder, 'root', name)), { recursive: true })
        await fs.writeFile(path.join(folder, 'root', name), bytes)
      }
      await fs.symlink('/etc/passwd', path.join(folder, 'root/in/link'))
      const archive = new Uint8Array(await new Response(tar.create({ cwd: folder, gzip: true }, ['root'])).arrayBuffer())
      const object = disk()
      const options = { cwd: `${ROOT}/copy`, strip: 2, filter: (name: string) => name.startsWith('root/in/') }
      await object.extract(stream(archive), options)
      const found = await object.fs.readdir(`${ROOT}/copy`, { recursive: true, withFileTypes: true })
      expect(found.filter(entry => !entry.isDirectory()).map(entry => entry.name).sort()).toEqual(['a.txt', 'empty', long])
      expect((await object.fs.readFile(`${ROOT}/copy/deep/${long}`)).equals(files[`in/deep/${long}`])).toBe(true)
      await expect(disk().extract(stream(archive.slice(0, archive.length - 20)), options)).rejects.toThrow()
    } finally { await fs.rm(folder, { recursive: true, force: true }) }
  })
})
