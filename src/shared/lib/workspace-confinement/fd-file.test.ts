import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FdFile } from './fd-file'

describe('FdFile', () => {
  let dir: string
  const file = (name: string) => path.join(dir, name)
  const open = (name: string) => new FdFile(fs.openSync(file(name), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK))
  const closed = (fd: number): boolean => {
    try {
      fs.fstatSync(fd)
      return false
    } catch {
      return true
    }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-file-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('reads a whole file of any size exactly, as Node does', async () => {
    // Around every boundary the reader has: empty, one byte, the chunk size and either side of it, several chunks.
    for (const size of [0, 1, 100, 65535, 65536, 65537, 131072, 1_000_003]) {
      const bytes = Buffer.alloc(size)
      for (let i = 0; i < size; i++) bytes[i] = (i * 31 + size) % 251
      fs.writeFileSync(file(`f${size}`), bytes)
      const f = open(`f${size}`)
      const read = await f.readFile()
      await f.close()
      expect(read.length, `size ${size}`).toBe(size)
      expect(read.equals(bytes), `size ${size}`).toBe(true)
    }
  })

  it('reads to the end of a file that grew after it was opened', async () => {
    fs.writeFileSync(file('growing'), 'a'.repeat(1000))
    const f = open('growing')
    await f.stat()
    fs.appendFileSync(file('growing'), 'b'.repeat(200_000))
    const read = await f.readFile()
    await f.close()
    expect(read.length).toBe(201_000)
    expect(read.subarray(0, 1000).toString()).toBe('a'.repeat(1000))
    expect(read.subarray(1000).toString()).toBe('b'.repeat(200_000))
  })

  it('reads what is left of a file that shrank after it was opened', async () => {
    fs.writeFileSync(file('shrinking'), 'x'.repeat(50_000))
    const f = open('shrinking')
    fs.truncateSync(file('shrinking'), 10)
    const read = await f.readFile()
    await f.close()
    expect(read.toString()).toBe('x'.repeat(10))
  })

  it('refuses to read a directory, as EISDIR', async () => {
    fs.mkdirSync(file('folder'))
    const f = open('folder')
    await expect(f.readFile()).rejects.toMatchObject({ code: 'EISDIR' })
    await f.close()
  })

  it('refuses to read a named pipe as a file, without waiting on it', async () => {
    const { execFileSync } = await import('child_process')
    execFileSync('mkfifo', [file('pipe')])
    const f = open('pipe')
    await expect(f.readFile()).rejects.toMatchObject({ code: 'ENXIO' })
    await f.close()
  })

  it('reads at an offset, and reports the end of the file as zero bytes', async () => {
    fs.writeFileSync(file('offsets'), '0123456789')
    const f = open('offsets')
    const buffer = Buffer.alloc(4)
    expect(await f.read(buffer, 0, 4, 3)).toEqual({ bytesRead: 4 })
    expect(buffer.toString()).toBe('3456')
    expect(await f.read(buffer, 0, 4, 8)).toEqual({ bytesRead: 2 })
    expect(await f.read(buffer, 0, 4, 10)).toEqual({ bytesRead: 0 })
    await f.close()
  })

  it('streams a range, in the chunk size asked for, and closes the file when the stream ends', async () => {
    fs.writeFileSync(file('ranged'), Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)))
    const fd = fs.openSync(file('ranged'), fs.constants.O_RDONLY)
    const stream = new FdFile(fd).createReadStream({ start: 100, end: 899, highWaterMark: 128 })
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    expect(chunks.map((chunk) => chunk.length)).toEqual([128, 128, 128, 128, 128, 128, 32])
    expect(Buffer.concat(chunks).equals(Buffer.from(Array.from({ length: 800 }, (_, i) => (i + 100) % 256)))).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(closed(fd)).toBe(true)
  })

  it('closes the file when a stream is abandoned part way', async () => {
    fs.writeFileSync(file('abandoned'), 'x'.repeat(500_000))
    const fd = fs.openSync(file('abandoned'), fs.constants.O_RDONLY)
    const stream = new FdFile(fd).createReadStream({ highWaterMark: 1024 })
    await new Promise((resolve) => stream.once('data', resolve))
    stream.destroy()
    await new Promise<void>((resolve) => stream.once('close', () => resolve()))
    expect(closed(fd)).toBe(true)
  })

  it('closes once: a second close, or a close after a stream took the file, leaves other files alone', async () => {
    fs.writeFileSync(file('once'), 'x')
    const fd = fs.openSync(file('once'), fs.constants.O_RDONLY)
    const f = new FdFile(fd)
    await f.close()
    // The number is free now and goes to the next file opened. Closing again must not close that one.
    const reused = fs.openSync(file('once'), fs.constants.O_RDONLY)
    expect(reused).toBe(fd)
    await f.close()
    expect(closed(reused)).toBe(false)
    fs.closeSync(reused)

    const streamed = new FdFile(fs.openSync(file('once'), fs.constants.O_RDONLY))
    const stream = streamed.createReadStream()
    for await (const _ of stream) void _
    await new Promise((resolve) => setImmediate(resolve))
    const next = fs.openSync(file('once'), fs.constants.O_RDONLY)
    await streamed.close()
    expect(closed(next)).toBe(false)
    fs.closeSync(next)
  })
})
