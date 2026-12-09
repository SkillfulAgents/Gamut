import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalFileOps, createLocalFileOps } from './local-file-ops'
import { describeFileOpsContract } from './testing/file-ops-contract'
import { readAllBytes } from './testing/in-memory-file-ops'
import { WorkspaceFileError } from './workspace-path'

async function tempRoot(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-file-ops-'))
}

// The contract, over a real directory. The workspace directory itself does
// not exist until the first write, like a freshly created agent's.
describeFileOpsContract('LocalFileOps', async () => {
  const parent = await tempRoot()
  const root = path.join(parent, 'workspace')
  return {
    files: new LocalFileOps(() => root),
    dispose: () => fs.promises.rm(parent, { recursive: true, force: true }),
  }
})

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof WorkspaceFileError) return error.code
    throw error
  }
  throw new Error('expected a WorkspaceFileError')
}

describe('LocalFileOps — links and host files', () => {
  let parent: string
  let root: string
  let outside: string
  let files: LocalFileOps

  beforeEach(async () => {
    parent = await tempRoot()
    root = path.join(parent, 'workspace')
    outside = path.join(parent, 'outside')
    await fs.promises.mkdir(root)
    await fs.promises.mkdir(outside)
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret')
    files = new LocalFileOps(() => root)
  })

  afterEach(async () => {
    await fs.promises.rm(parent, { recursive: true, force: true })
  })

  it('resolve refuses an absent path below a link that leads out of the workspace', async () => {
    // A link swapped in for a directory escapes for every name below it,
    // present or not: an absent transcript under it must not read as merely absent.
    await fs.promises.symlink(outside, path.join(root, 'sessions'))
    expect(await codeOf(files.resolve('sessions/missing.jsonl'))).toBe('outside-workspace')
    expect(await codeOf(files.resolve('sessions/deeper/missing.jsonl'))).toBe('outside-workspace')
    // An absent path below a real directory is simply absent.
    await fs.promises.mkdir(path.join(root, 'real'))
    expect(await files.resolve('real/missing.jsonl')).toBeNull()
    expect(await files.resolve('never/made/missing.jsonl')).toBeNull()
  })

  it('a confined write with existingParent refuses a missing parent instead of making it', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('x')); controller.close() } })
    expect(await codeOf(files.write('gone/x.txt', body, { confined: true, existingParent: true }))).toBe('not-found')
    expect(fs.existsSync(path.join(root, 'gone'))).toBe(false)
  })

  it('publishes under the lock after the content is written, and cleans up a refused write under it too', async () => {
    const body = () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('x')); controller.close() } })
    let held = false
    const lock = async (fn: () => Promise<void>) => { held = true; try { await fn() } finally { held = false } }
    const seen: string[] = []
    await files.write('a.txt', body(), {
      confined: true,
      lock,
      beforePublish: async (destination) => {
        expect(held).toBe(true)
        expect(fs.existsSync(destination)).toBe(false)
        seen.push(destination)
      },
    })
    expect(seen).toEqual([path.join(await fs.promises.realpath(root), 'a.txt')])
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('x')

    // The cleanup's identity check and its removal both run under the lock.
    const rm = fs.promises.rm
    const lstat = fs.promises.lstat
    const removedHeld: boolean[] = []
    const checkedHeld: boolean[] = []
    const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (...args: Parameters<typeof rm>) => {
      removedHeld.push(held)
      return rm(...args)
    })
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(((...args: Parameters<typeof lstat>) => {
      if (String(args[0]).endsWith('.tmp')) checkedHeld.push(held)
      return lstat(...args)
    }) as typeof lstat)
    try {
      await expect(files.write('b.txt', body(), { confined: true, lock, beforePublish: async () => { throw new Error('refused') } })).rejects.toThrow('refused')
    } finally {
      rmSpy.mockRestore()
      lstatSpy.mockRestore()
    }
    expect(removedHeld).toEqual([true])
    expect(checkedHeld.length).toBeGreaterThan(0)
    expect(checkedHeld.every(Boolean)).toBe(true)
    expect(fs.readdirSync(root).sort()).toEqual(['a.txt'])
  })

  it('never publishes a link that took the staged file\'s name, and keeps the file it would replace', async () => {
    await fs.promises.writeFile(path.join(root, 'a.txt'), 'old')
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('new')); controller.close() } })
    const write = files.write('a.txt', body, {
      confined: true,
      lock: (fn) => fn(),
      beforePublish: async () => {
        const staged = fs.readdirSync(root).find((name) => name.endsWith('.tmp'))
        if (!staged) throw new Error('expected a staged file')
        fs.rmSync(path.join(root, staged))
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, staged))
      },
    })
    expect(await codeOf(write)).toBe('not-found')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('old')
  })

  it('never removes a file moved onto the staged name when the write fails', async () => {
    await fs.promises.writeFile(path.join(root, 'a.txt'), 'old')
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('new')); controller.close() } })
    let staged = ''
    const write = files.write('a.txt', body, {
      confined: true,
      lock: (fn) => fn(),
      beforePublish: async () => {
        staged = fs.readdirSync(root).find((name) => name.endsWith('.tmp')) ?? ''
        fs.renameSync(path.join(root, 'a.txt'), path.join(root, staged))
      },
    })
    expect(await codeOf(write)).toBe('not-found')
    expect(fs.readFileSync(path.join(root, staged), 'utf8')).toBe('old')
  })

  it('a confined write with exactRoot refuses a root that resolves somewhere else', async () => {
    const alias = path.join(parent, 'alias')
    await fs.promises.symlink(outside, alias)
    const viaAlias = new LocalFileOps(() => alias)
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('x')); controller.close() } })
    expect(await codeOf(viaAlias.write('x.txt', body, { confined: true, exactRoot: true }))).toBe('not-found')
    expect(fs.readdirSync(outside)).toEqual(['secret.txt'])
  })

  it('resolve reports where a link leads inside the workspace', async () => {
    await fs.promises.mkdir(path.join(root, 'real'))
    await fs.promises.writeFile(path.join(root, 'real', 'x.txt'), 'x')
    await fs.promises.symlink(path.join(root, 'real'), path.join(root, 'alias'))
    expect(await files.resolve('alias')).toBe('real')
    expect(await files.resolve('alias/x.txt')).toBe('real/x.txt')
    expect(await files.resolve('real/x.txt')).toBe('real/x.txt')
  })

  it('resolve refuses a link that leaves the workspace', async () => {
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'leak.txt'))
    await fs.promises.symlink(outside, path.join(root, 'leakdir'))
    expect(await codeOf(files.resolve('leak.txt'))).toBe('outside-workspace')
    expect(await codeOf(files.resolve('leakdir/secret.txt'))).toBe('outside-workspace')
  })

  it('resolve reads a dangling or looping link as absent', async () => {
    await fs.promises.symlink(path.join(root, 'nowhere'), path.join(root, 'dangling.txt'))
    await fs.promises.symlink('loop', path.join(root, 'loop'))
    expect(await files.resolve('dangling.txt')).toBeNull()
    expect(await files.resolve('loop')).toBeNull()
    expect(await files.stat('dangling.txt')).toBeNull()
    expect(await files.stat('loop')).toBeNull()
    expect(await files.getDoc('loop')).toBeNull()
  })

  it('links are not listed', async () => {
    await fs.promises.writeFile(path.join(root, 'real.txt'), 'r')
    await fs.promises.symlink(path.join(root, 'real.txt'), path.join(root, 'alias.txt'))
    expect((await files.list('')).map((entry) => entry.name)).toEqual(['real.txt'])
  })

  it('delete removes the link, not what it points at', async () => {
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'leak.txt'))
    await files.delete('leak.txt')
    expect(fs.existsSync(path.join(root, 'leak.txt'))).toBe(false)
    expect(await fs.promises.readFile(path.join(outside, 'secret.txt'), 'utf-8')).toBe('secret')
  })

  it('putDoc keeps the mode of the file it replaces', async () => {
    await fs.promises.writeFile(path.join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    await files.putDoc('run.sh', '#!/bin/sh\necho hi\n')
    expect((await fs.promises.stat(path.join(root, 'run.sh'))).mode & 0o777).toBe(0o755)
    expect(await fs.promises.readFile(path.join(root, 'run.sh'), 'utf-8')).toBe('#!/bin/sh\necho hi\n')
  })

  it('write leaves the previous file intact when the source fails', async () => {
    await fs.promises.writeFile(path.join(root, 'data.bin'), 'old')
    // The source fails after its first chunk was consumed, the way a dropped
    // upload does; erroring before a reader attaches would surface as an
    // unhandled error outside the test.
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'))
      },
      pull(controller) {
        controller.error(new Error('source broke'))
      },
    })
    await expect(files.write('data.bin', failing)).rejects.toThrow('source broke')
    expect(await fs.promises.readFile(path.join(root, 'data.bin'), 'utf-8')).toBe('old')
    expect((await fs.promises.readdir(root)).filter((name) => name.includes('.tmp'))).toEqual([])
  })

  it('write cancels the source when the destination is refused', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    expect(['invalid-path', 'outside-workspace']).toContain(await codeOf(files.write('../outside/new.txt', body)))
    expect(cancelled).toBe(true)
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false)
  })

  it('write cancels the source when the destination cannot be opened', async () => {
    // A read-only directory: the destination passes containment, then the
    // temp file cannot be created. The source is a file on this machine, the
    // way an upload assembled in the temp dir is; it must not stay open.
    await fs.promises.mkdir(path.join(root, 'sealed'), { mode: 0o500 })
    await fs.promises.writeFile(path.join(outside, 'upload.bin'), 'payload')
    const source = fs.createReadStream(path.join(outside, 'upload.bin'))
    try {
      expect(await codeOf(files.write('sealed/upload.bin', Readable.toWeb(source) as ReadableStream<Uint8Array>))).toBe('not-accessible')
      await new Promise((resolve) => setImmediate(resolve))
      expect(source.destroyed).toBe(true)
    } finally {
      await fs.promises.chmod(path.join(root, 'sealed'), 0o700)
    }
  })

  it('creates a write\'s parent directories only when the write finds them missing', async () => {
    const mkdir = vi.spyOn(fs.promises, 'mkdir')
    try {
      await files.putDoc('top.txt', 'in the root')
      expect(mkdir).not.toHaveBeenCalled()

      await files.putDoc('deep/er/doc.txt', 'nested')
      expect(mkdir).toHaveBeenCalledTimes(1)
      expect(await fs.promises.readFile(path.join(root, 'deep', 'er', 'doc.txt'), 'utf-8')).toBe('nested')

      mkdir.mockClear()
      await files.write('deep/er/blob.bin', new Uint8Array([1]))
      expect(mkdir).not.toHaveBeenCalled()
    } finally {
      mkdir.mockRestore()
    }
  })

  it('stat reports the permission bits', async () => {
    await fs.promises.writeFile(path.join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
    await fs.promises.writeFile(path.join(root, 'notes.txt'), 'n', { mode: 0o644 })
    expect((await files.stat('run.sh'))?.mode).toBe(0o755)
    expect((await files.stat('notes.txt'))?.mode).toBe(0o644)
  })

  it('getDoc hands back the bytes it read, not a copy', async () => {
    await fs.promises.writeFile(path.join(root, 'doc.bin'), Buffer.from([1, 2, 3]))
    const bytes = await files.getDoc('doc.bin')
    expect(Buffer.isBuffer(bytes)).toBe(true)
  })

  it('copyHostFile keeps the mode of the file it copies', async () => {
    await fs.promises.writeFile(path.join(outside, 'tool.sh'), '#!/bin/sh\n', { mode: 0o755 })
    await files.mkdir('bin')
    await files.copyHostFile(path.join(outside, 'tool.sh'), 'bin/tool.sh')
    expect((await fs.promises.stat(path.join(root, 'bin', 'tool.sh'))).mode & 0o777).toBe(0o755)
    expect(await fs.promises.readFile(path.join(outside, 'tool.sh'), 'utf-8')).toBe('#!/bin/sh\n')
  })

  it('write rejects, without an unhandled error, when the source fails before the destination is open', async () => {
    // The zip reader fails an entry's stream the moment it inflates past its
    // declared size, which can be before the writer has opened its temp file.
    // A stream failing with nobody listening takes the whole process down.
    const uncaught: unknown[] = []
    const record = (error: unknown) => {
      uncaught.push(error)
    }
    process.on('uncaughtException', record)
    try {
      const failing = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('entry inflated past its declared size'))
        },
      })
      await expect(files.write('imported.bin', failing)).rejects.toThrow('entry inflated past its declared size')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(uncaught).toEqual([])
      expect(await files.stat('imported.bin')).toBeNull()
      expect((await fs.promises.readdir(root)).filter((name) => name.includes('.tmp'))).toEqual([])
    } finally {
      process.off('uncaughtException', record)
    }
  })

  it('copyHostFile replaces a link at the destination instead of writing through it', async () => {
    // The agent can plant a link in uploads/ from inside the container; the
    // next folder upload with that entry name must not follow it.
    await files.mkdir('uploads')
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'uploads', 'exist.txt'))
    await fs.promises.writeFile(path.join(outside, 'exist.txt'), 'uploaded')

    await files.copyHostFile(path.join(outside, 'exist.txt'), 'uploads/exist.txt')

    expect(await fs.promises.readFile(path.join(outside, 'secret.txt'), 'utf-8')).toBe('secret')
    expect((await fs.promises.lstat(path.join(root, 'uploads', 'exist.txt'))).isSymbolicLink()).toBe(false)
    expect(await fs.promises.readFile(path.join(root, 'uploads', 'exist.txt'), 'utf-8')).toBe('uploaded')
  })

  it('copyHostFile replaces a dangling link and overwrites an existing file', async () => {
    await files.mkdir('uploads')
    await fs.promises.symlink(path.join(outside, 'nowhere.txt'), path.join(root, 'uploads', 'dangling.txt'))
    await fs.promises.writeFile(path.join(root, 'uploads', 'old.txt'), 'old')
    await fs.promises.writeFile(path.join(outside, 'new.txt'), 'new')

    await files.copyHostFile(path.join(outside, 'new.txt'), 'uploads/dangling.txt')
    await files.copyHostFile(path.join(outside, 'new.txt'), 'uploads/old.txt')

    expect(fs.existsSync(path.join(outside, 'nowhere.txt'))).toBe(false)
    expect((await fs.promises.lstat(path.join(root, 'uploads', 'dangling.txt'))).isSymbolicLink()).toBe(false)
    expect(await fs.promises.readFile(path.join(root, 'uploads', 'dangling.txt'), 'utf-8')).toBe('new')
    expect(await fs.promises.readFile(path.join(root, 'uploads', 'old.txt'), 'utf-8')).toBe('new')
  })
})

// The agent owns the workspace and can plant a link in it from inside its
// container. A read must never deliver what such a link points at (SUP-1941).
describe('LocalFileOps — reads stay inside the workspace', () => {
  let parent: string
  let root: string
  let outside: string
  let files: LocalFileOps

  beforeEach(async () => {
    parent = await tempRoot()
    root = path.join(parent, 'workspace')
    outside = path.join(parent, 'outside')
    await fs.promises.mkdir(path.join(root, 'real'), { recursive: true })
    await fs.promises.mkdir(outside)
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret')
    await fs.promises.writeFile(path.join(root, 'real', 'x.txt'), 'inside')
    files = new LocalFileOps(() => root)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.promises.rm(parent, { recursive: true, force: true })
  })

  const escapes: Array<{ name: string; path: string; plant: () => Promise<void> }> = [
    {
      name: 'a linked file',
      path: 'leak.txt',
      plant: () => fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'leak.txt')),
    },
    {
      name: 'a file below a linked folder',
      path: 'leakdir/secret.txt',
      plant: () => fs.promises.symlink(outside, path.join(root, 'leakdir')),
    },
    {
      name: 'a relative link',
      path: 'relative.txt',
      plant: () => fs.promises.symlink(path.join('..', 'outside', 'secret.txt'), path.join(root, 'relative.txt')),
    },
    {
      name: 'a file below a linked folder inside a real one',
      path: 'real/leakdir/secret.txt',
      plant: () => fs.promises.symlink(path.join('..', '..', 'outside'), path.join(root, 'real', 'leakdir')),
    },
  ]

  for (const escape of escapes) {
    describe(`through ${escape.name}`, () => {
      beforeEach(() => escape.plant())

      it('getDoc reads it as absent', async () => {
        expect(await files.getDoc(escape.path)).toBeNull()
      })

      it('stat reads it as absent', async () => {
        expect(await files.stat(escape.path)).toBeNull()
      })

      it('read refuses it', async () => {
        expect(await codeOf(files.read(escape.path))).toBe('outside-workspace')
      })

      it('open refuses it, asked to confine or not', async () => {
        expect(await codeOf(files.open(escape.path))).toBe('outside-workspace')
        expect(await codeOf(files.open(escape.path, { confined: true }))).toBe('outside-workspace')
      })

      it('readSized refuses it, asked to confine or not', async () => {
        expect(await codeOf(files.readSized(escape.path))).toBe('outside-workspace')
        expect(await codeOf(files.readSized(escape.path, { confined: true }))).toBe('outside-workspace')
      })
    })
  }

  it('a linked folder is neither listed nor described', async () => {
    await fs.promises.symlink(outside, path.join(root, 'leakdir'))
    expect(await codeOf(files.list('leakdir'))).toBe('not-found')
    expect(await files.stat('leakdir')).toBeNull()
  })

  it('a link that stays inside the workspace still reads', async () => {
    await fs.promises.symlink('real', path.join(root, 'alias'))
    await fs.promises.symlink(path.join(root, 'real', 'x.txt'), path.join(root, 'alias.txt'))
    for (const target of ['alias/x.txt', 'alias.txt']) {
      expect(Buffer.from((await files.getDoc(target)) ?? []).toString()).toBe('inside')
      expect((await files.stat(target))?.kind).toBe('file')
      expect(Buffer.from(await readAllBytes(await files.read(target))).toString()).toBe('inside')
      const { size, stream } = await files.readSized(target)
      expect(size).toBe(6)
      expect(Buffer.from(await readAllBytes(stream)).toString()).toBe('inside')
    }
    expect((await files.stat('alias'))?.kind).toBe('directory')
    expect((await files.list('alias')).map((entry) => entry.path)).toEqual(['alias/x.txt'])
  })

  it('a ranged read of a file inside the workspace delivers the range', async () => {
    expect(Buffer.from(await readAllBytes(await files.read('real/x.txt', { start: 2, end: 4 }))).toString()).toBe('sid')
    expect(await codeOf(files.read('real/x.txt', { start: 0, end: 6 }))).toBe('invalid-path')
  })

  it('a dangling or looping link is absent to read and open', async () => {
    await fs.promises.symlink(path.join(root, 'nowhere'), path.join(root, 'dangling.txt'))
    await fs.promises.symlink('loop', path.join(root, 'loop'))
    for (const target of ['dangling.txt', 'loop']) {
      expect(await codeOf(files.read(target))).toBe('not-found')
      expect(await codeOf(files.open(target))).toBe('not-found')
    }
  })

  it('a workspace whose own directory is reached through a link reads normally', async () => {
    const alias = path.join(parent, 'alias')
    await fs.promises.symlink(root, alias)
    const viaAlias = new LocalFileOps(() => alias)
    expect(Buffer.from((await viaAlias.getDoc('real/x.txt')) ?? []).toString()).toBe('inside')
    expect((await viaAlias.stat('real/x.txt'))?.kind).toBe('file')
    expect((await viaAlias.list('real')).map((entry) => entry.name)).toEqual(['x.txt'])
  })

  // The agent runs while the host reads, so it can swap a file for a link at
  // any moment. The swap is made here at the last moment it could matter:
  // after anything the host looked up about the path, just before it opens.
  function swapJustBeforeOpening(swap: () => void): void {
    const open = fs.promises.open
    let swapped = false
    vi.spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof open>) => {
      if (!swapped) {
        swapped = true
        swap()
      }
      return open(...args)
    }) as typeof open)
  }

  it('a file swapped for a link just before it is opened is not read', async () => {
    swapJustBeforeOpening(() => {
      fs.rmSync(path.join(root, 'real', 'x.txt'))
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'real', 'x.txt'))
    })
    expect(await files.getDoc('real/x.txt')).toBeNull()
  })

  it('a folder swapped for a link just before a file in it is opened is not read through', async () => {
    await fs.promises.writeFile(path.join(root, 'real', 'secret.txt'), 'inside')
    swapJustBeforeOpening(() => {
      fs.renameSync(path.join(root, 'real'), path.join(root, 'moved'))
      fs.symlinkSync(outside, path.join(root, 'real'))
    })
    expect(await files.getDoc('real/secret.txt')).toBeNull()
    expect(await codeOf(files.read('real/secret.txt'))).toBe('outside-workspace')
    expect(await codeOf(files.open('real/secret.txt'))).toBe('outside-workspace')
  })

  it('a folder that is not a file is refused by every read', async () => {
    expect(await codeOf(files.getDoc('real'))).toBe('not-a-file')
    expect(await codeOf(files.read('real'))).toBe('not-a-file')
    expect(await codeOf(files.readSized('real'))).toBe('not-a-file')
    // A link inside the workspace that leads back to the workspace itself.
    await fs.promises.symlink('.', path.join(root, 'self'))
    expect(await codeOf(files.getDoc('self'))).toBe('not-a-file')
  })

  it('list tells a missing folder from a file where a folder of the path should be', async () => {
    expect(await codeOf(files.list('never-made'))).toBe('not-found')
    expect(await codeOf(files.list('real/x.txt'))).toBe('not-a-directory')
    expect(await codeOf(files.list('real/x.txt/sub'))).toBe('not-a-directory')
  })

  // Linux places an opened file through /proc. Without it nothing can be
  // placed, and a read that answered "missing" would make every workspace
  // look empty with no sign of why.
  it.runIf(process.platform === 'linux')('fails loudly, not as a missing file, when /proc cannot say where an opened file is', async () => {
    const realpath = fs.promises.realpath
    const stat = fs.promises.stat
    const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (...args: Parameters<typeof realpath>) => {
      if (String(args[0]).startsWith('/proc/self/fd/')) throw enoent()
      return realpath(...args)
    }) as typeof realpath)

    // /proc is there: the file was removed after it was opened, and reads as absent.
    expect(await files.getDoc('real/x.txt')).toBeNull()

    vi.spyOn(fs.promises, 'stat').mockImplementation((async (...args: Parameters<typeof stat>) => {
      if (String(args[0]) === '/proc/self/fd') throw enoent()
      return stat(...args)
    }) as typeof stat)
    await expect(files.getDoc('real/x.txt')).rejects.toThrow('/proc/self/fd is not readable')
    await expect(files.read('real/x.txt')).rejects.toThrow('/proc/self/fd is not readable')
  })

  it('an open file keeps delivering the file it opened when its name is given to a link', async () => {
    const file = await files.open('real/x.txt')
    try {
      await fs.promises.rm(path.join(root, 'real', 'x.txt'))
      await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'real', 'x.txt'))
      expect(Buffer.from(await file.readAt(0, 16)).toString()).toBe('inside')
    } finally {
      await file.close()
    }
  })
})

// The other half of SUP-1941: a link the agent planted must not make the host
// write, create or delete outside the workspace either.
describe('LocalFileOps — writes stay inside the workspace', () => {
  let parent: string
  let root: string
  let outside: string
  let files: LocalFileOps

  const bytes = (text: string) => new TextEncoder().encode(text)
  const outsideNames = () => fs.readdirSync(outside).sort()

  beforeEach(async () => {
    parent = await tempRoot()
    root = path.join(parent, 'workspace')
    outside = path.join(parent, 'outside')
    await fs.promises.mkdir(path.join(root, 'real'), { recursive: true })
    await fs.promises.mkdir(outside)
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret')
    await fs.promises.writeFile(path.join(root, 'real', 'x.txt'), 'inside')
    files = new LocalFileOps(() => root)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.promises.rm(parent, { recursive: true, force: true })
  })

  describe('below a folder that is a link out of the workspace', () => {
    beforeEach(() => fs.promises.symlink(outside, path.join(root, 'uploads')))
    afterEach(() => {
      // Nothing was made, changed or removed where the link leads.
      expect(outsideNames()).toEqual(['secret.txt'])
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
    })

    it('write is refused', async () => {
      expect(await codeOf(files.write('uploads/new.txt', bytes('x')))).toBe('outside-workspace')
    })

    it('write is refused for a path whose folders would have to be made there', async () => {
      expect(await codeOf(files.write('uploads/made/here/new.txt', bytes('x')))).toBe('outside-workspace')
    })

    it('putDoc is refused', async () => {
      expect(await codeOf(files.putDoc('uploads/new.txt', 'x'))).toBe('outside-workspace')
      expect(await codeOf(files.putDoc('uploads/secret.txt', 'overwritten'))).toBe('outside-workspace')
    })

    it('mkdir is refused', async () => {
      expect(await codeOf(files.mkdir('uploads/sub'))).toBe('outside-workspace')
      expect(await codeOf(files.mkdir('uploads/sub/deeper'))).toBe('outside-workspace')
    })

    it('append is refused', async () => {
      expect(await codeOf(files.append('uploads/log.txt', 'line\n'))).toBe('outside-workspace')
      expect(await codeOf(files.append('uploads/secret.txt', 'line\n'))).toBe('outside-workspace')
    })

    it('delete is refused', async () => {
      expect(await codeOf(files.delete('uploads/secret.txt'))).toBe('outside-workspace')
    })

    it('copyHostFile is refused', async () => {
      await fs.promises.writeFile(path.join(parent, 'host.txt'), 'from the host')
      expect(await codeOf(files.copyHostFile(path.join(parent, 'host.txt'), 'uploads/host.txt'))).toBe('outside-workspace')
    })
  })

  // A link that leads out reads as absent, so a caller that asks "is this
  // name free?" is told yes. What it then makes at that name must not be
  // made through the link (the skill import picks its folder this way).
  it('a name that reads as free because it is a link out takes no folder and no file', async () => {
    await fs.promises.symlink(outside, path.join(root, 'imported-skill'))
    expect(await files.stat('imported-skill')).toBeNull()
    expect(await codeOf(files.mkdir('imported-skill'))).toBe('outside-workspace')
    expect(await codeOf(files.write('imported-skill/SKILL.md', bytes('from the zip')))).toBe('outside-workspace')
    expect(outsideNames()).toEqual(['secret.txt'])
  })

  it.runIf(process.platform !== 'win32')('append refuses a named pipe without waiting for a reader', async () => {
    execFileSync('mkfifo', [path.join(root, 'pipe.jsonl')])
    expect(await codeOf(files.append('pipe.jsonl', 'line\n'))).toBe('not-a-file')
  })

  it('append creates the file again when it is removed between the lookup and the open', async () => {
    await fs.promises.writeFile(path.join(root, 'real', 'log.txt'), 'old\n')
    const open = fs.promises.open
    let removed = false
    vi.spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof open>) => {
      if (!removed) {
        removed = true
        fs.rmSync(path.join(root, 'real', 'log.txt'))
      }
      return open(...args)
    }) as typeof open)
    await files.append('real/log.txt', 'new\n')
    expect(fs.readFileSync(path.join(root, 'real', 'log.txt'), 'utf8')).toBe('new\n')
  })

  it('write is refused below a linked folder that sits inside a real one', async () => {
    await fs.promises.symlink(path.join('..', '..', 'outside'), path.join(root, 'real', 'leakdir'))
    expect(await codeOf(files.write('real/leakdir/deeper/new.txt', bytes('x')))).toBe('outside-workspace')
    expect(outsideNames()).toEqual(['secret.txt'])
  })

  it('append does not write through a file that is a link out of the workspace', async () => {
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'session.jsonl'))
    expect(await codeOf(files.append('session.jsonl', '{"line":1}\n'))).toBe('outside-workspace')
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('append does not create the file a dangling link points at', async () => {
    await fs.promises.symlink(path.join(outside, 'made-by-append.txt'), path.join(root, 'session.jsonl'))
    expect(await codeOf(files.append('session.jsonl', '{"line":1}\n'))).toBe('not-accessible')
    expect(outsideNames()).toEqual(['secret.txt'])
  })

  it('write and putDoc replace a link at the file\'s own name instead of writing through it', async () => {
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'a.txt'))
    await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(root, 'b.txt'))
    await files.write('a.txt', bytes('written'))
    await files.putDoc('b.txt', 'put')
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
    for (const [name, content] of [['a.txt', 'written'], ['b.txt', 'put']] as const) {
      expect((await fs.promises.lstat(path.join(root, name))).isSymbolicLink()).toBe(false)
      expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(content)
    }
  })

  it('links that stay inside the workspace still take writes', async () => {
    await fs.promises.symlink('real', path.join(root, 'alias'))
    await fs.promises.writeFile(path.join(root, 'real', 'log.txt'), 'one\n')
    await fs.promises.symlink(path.join('real', 'log.txt'), path.join(root, 'log-link.txt'))

    await files.write('alias/written.txt', bytes('w'))
    await files.putDoc('alias/made/put.txt', 'p')
    await files.mkdir('alias/sub/deeper')
    await files.append('alias/log.txt', 'two\n')
    await files.append('log-link.txt', 'three\n')
    await files.append('alias/new-log.txt', 'first\n')
    await files.delete('alias/x.txt')

    expect(fs.readFileSync(path.join(root, 'real', 'written.txt'), 'utf8')).toBe('w')
    expect(fs.readFileSync(path.join(root, 'real', 'made', 'put.txt'), 'utf8')).toBe('p')
    expect(fs.statSync(path.join(root, 'real', 'sub', 'deeper')).isDirectory()).toBe(true)
    expect(fs.readFileSync(path.join(root, 'real', 'log.txt'), 'utf8')).toBe('one\ntwo\nthree\n')
    expect(fs.readFileSync(path.join(root, 'real', 'new-log.txt'), 'utf8')).toBe('first\n')
    expect(fs.existsSync(path.join(root, 'real', 'x.txt'))).toBe(false)
    expect((await fs.promises.lstat(path.join(root, 'log-link.txt'))).isSymbolicLink()).toBe(true)
  })

  it('append adds to a file, creates it and its folders when absent, and refuses a folder', async () => {
    await files.append('logs/2026/a.log', 'one\n')
    await files.append('logs/2026/a.log', 'two\n')
    expect(fs.readFileSync(path.join(root, 'logs', '2026', 'a.log'), 'utf8')).toBe('one\ntwo\n')
    expect(await codeOf(files.append('real', 'x'))).toBe('not-a-file')
  })

  it('mkdir of a folder that exists is a no-op, and a file in the way is refused', async () => {
    await files.mkdir('real')
    expect(await codeOf(files.mkdir('real/x.txt'))).toBe('not-a-directory')
    expect(await codeOf(files.mkdir('real/x.txt/sub'))).toBe('not-a-directory')
  })

  it('delete of a path below a folder that is not there is a no-op', async () => {
    await files.delete('never/made/file.txt')
    await files.delete('never', { recursive: true })
  })

  // The agent swaps a real folder for a link right after the host looked at
  // where the folder is. What the host then writes must not land outside.
  it('a folder swapped for a link after the check takes no write', async () => {
    const realpath = fs.promises.realpath
    let swapped = false
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (...args: Parameters<typeof realpath>) => {
      const result = await realpath(...args)
      if (!swapped && String(args[0]).endsWith(path.join('workspace', 'real'))) {
        swapped = true
        fs.renameSync(path.join(root, 'real'), path.join(root, 'moved'))
        fs.symlinkSync(outside, path.join(root, 'real'))
      }
      return result
    }) as typeof realpath)

    expect(await codeOf(files.write('real/new.txt', bytes('x')))).toBe('outside-workspace')
    expect(swapped).toBe(true)
    expect(outsideNames()).toEqual(['secret.txt'])
  })
})

describe('createLocalFileOps', () => {
  it('reads the workspace directory for the slug at call time', async () => {
    const parent = await tempRoot()
    try {
      let generation = 'first'
      const files = createLocalFileOps('agent-a', {
        getAgentWorkspaceDir: (slug) => path.join(parent, generation, slug),
      })
      await files.putDoc('note.txt', 'one')
      expect(fs.existsSync(path.join(parent, 'first', 'agent-a', 'note.txt'))).toBe(true)

      generation = 'second'
      await files.putDoc('note.txt', 'two')
      expect(fs.existsSync(path.join(parent, 'second', 'agent-a', 'note.txt'))).toBe(true)
    } finally {
      await fs.promises.rm(parent, { recursive: true, force: true })
    }
  })
})
