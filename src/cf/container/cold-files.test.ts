import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createWorkspaceService } from './cf-workspace-service.mjs'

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
    const post = (path: string) => fetch(origin + path, { method: 'POST' })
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
