import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import { describe, expect, it } from 'vitest'
import type { DiskFs } from '@shared/lib/volumes/github-disk'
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
