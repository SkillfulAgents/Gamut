import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { createWorkspaceService } from './cf-workspace-service.mjs'
import { packStream } from './workspace-pack.mjs'

it('launches only after the mount is ready and never requests the saved file list', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'workspace-mount-'))
  const calls: string[] = []
  const store = vi.fn(async () => new Response(null, { status: 500 }))
  const service = createWorkspaceService({
    workspace, store: 'http://workspace.internal', fetch: store,
    mountWorkspace: async () => {
      calls.push('mounted')
      return { lower: workspace, upper: workspace }
    },
    launch: () => {
      calls.push('launched')
      return new EventEmitter()
    },
    exit: vi.fn(),
  })
  const server = http.createServer(service.handle)
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const post = (path: string) => fetch(origin + path, { method: 'POST', body: JSON.stringify({ pack: null }) })
    expect((await fetch(origin)).headers.get('x-workspace')).toBe('fuse')
    expect((await post('/launch')).status).toBe(409)
    expect((await post('/mount')).status).toBe(204)
    expect((await post('/launch')).status).toBe(200)
    expect((await post('/mount')).status).toBe(409)
    expect(calls).toEqual(['mounted', 'launched'])
    expect(store).not.toHaveBeenCalled()
  } finally {
    service.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(workspace, { recursive: true, force: true })
  }
})

it.each(['complete', 'truncated'])('unpacks a %s pack beside the mount and never publishes partial files', async (archive) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-kept-'))
  const generation = '00000000-0000-4000-8000-000000000001'
  await mkdir(join(root, 'last/reports'), { recursive: true })
  await writeFile(join(root, 'last/reports/q3.md'), '# Q3 report')
  await writeFile(join(root, 'last/notes.md'), '# Notes v1')
  const { stream, done } = packStream(join(root, 'last'), ['reports/q3.md', 'notes.md'])
  const pack = Buffer.concat(await Array.fromAsync(stream))
  await done
  const bytes = archive === 'complete' ? pack : zstdCompressSync(zstdDecompressSync(pack).subarray(0, 520))
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const store = vi.fn(async (input: string | URL | Request) => (new URL(String(input)).pathname === `/pack/${generation}.tar.zst` ? new Response(bytes) : new Response(null, { status: 500 })))
  const service = createWorkspaceService({
    workspace: root, store: 'http://workspace.internal', fetch: store,
    mountWorkspace: async () => ({ lower: root, upper: root, kept: join(root, 'kept') }),
    launch: () => new EventEmitter(),
    exit: vi.fn(),
  })
  const server = http.createServer(service.handle)
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const mounted = await fetch(`${origin}/mount`, { method: 'POST', body: JSON.stringify({ pack: { generation, changed: ['notes.md'] } }) })

    expect(mounted.status).toBe(204)
    if (archive === 'truncated') {
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.stringContaining('unpacking pack'), expect.any(Error)))
      expect(await readdir(join(root, 'kept'))).toEqual([])
      return
    }
    await vi.waitFor(async () => expect(await readFile(join(root, 'kept/warm/reports/q3.md'), 'utf8')).toBe('# Q3 report'), { timeout: 5_000 })
    expect(await readdir(join(root, 'kept/warm'))).toEqual(['reports'])
  } finally {
    errors.mockRestore()
    service.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
