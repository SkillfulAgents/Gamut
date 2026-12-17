/**
 * Every test of the shared GitHub sync (github-sync.test.ts), over the drive object's storage in place of
 * this machine's disk. Those tests look at the copy with `fs`, and watch the sync's own calls of it, so
 * `fs` itself answers from the object's storage for the drive's folder here.
 */
import { vi } from 'vitest'
import type { DiskFs, GithubDisk } from '@shared/lib/volumes/github-disk'

type Calls = Record<string, (...args: unknown[]) => Promise<unknown>>
// By the drive's folder: the storage outlives the modules, which some tests load again as a restart does.
const disks = vi.hoisted(() => new Map<string, { disk: GithubDisk; calls: Calls }>())

vi.mock('node:fs/promises', async (original) => {
  const real = (await original<{ default: Calls }>()).default
  const routed: Calls = { ...real }
  for (const name of ['rm', 'mkdir', 'lstat', 'stat', 'realpath', 'readFile', 'writeFile', 'readdir', 'rename', 'unlink', 'rmdir']) {
    routed[name] = async (path, ...rest) => {
      const folder = /^.*\/volumes\/volume(?=\/|$)/.exec(String(path))?.[0]
      const calls = folder === undefined ? undefined : disks.get(folder)?.calls
      if (!calls) return real[name](path, ...rest)
      // The drive's folder is always there in its object; on a machine it goes with the last of what is in it.
      if (name === 'stat' && path === folder && !(await calls.readdir(path) as unknown[]).length) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      const answer = await calls[name](path, ...rest)
      return name === 'readFile' && rest[0] === 'utf8' ? String(answer) : answer
    }
  }
  return { default: routed, ...routed }
})

vi.mock('@shared/lib/volumes/github-disk', async () => {
  const { default: fs } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { getDataDir } = await import('@shared/lib/config/data-dir')
  const { GithubObjectDisk } = await import('./github-object-disk')
  const { memorySql } = await import('../testing/memory-sql')
  return {
    githubDisk: (id: string) => {
      const folder = join(getDataDir(), 'volumes', id)
      const made = disks.get(folder)
      if (made) return made.disk
      const disk = new GithubObjectDisk(memorySql(), folder)
      disks.set(folder, { disk, calls: disk.fs as unknown as Calls })
      return Object.assign(disk, { fs: fs as DiskFs })
    },
  }
})

await import('@shared/lib/volumes/github-sync.test')
