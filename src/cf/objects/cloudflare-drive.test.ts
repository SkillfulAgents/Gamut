import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurableObjectState } from 'cloudflare:workers'
import { scoped, requestLifetime } from '@shared/lib/execution-scope'

const kept = scoped(() => new Set<string>())
const app = vi.hoisted(() => ({ boot: vi.fn(async () => {}), serveInObject: vi.fn(), serveContainerRequest: vi.fn(async () => new Response('worker')), runAsDrive: (_drive: string, _disk: unknown, work: () => unknown) => work() }))
vi.mock('../boot', () => app)
const interrupted = vi.hoisted(() => ({ noteInterruptedUpload: vi.fn(async (_request: Request) => {}) }))
vi.mock('../lib/interrupted-upload', () => interrupted)
const mounts = vi.hoisted(() => ({ driveOfMount: vi.fn(), existingDrive: vi.fn() }))
vi.mock('@shared/lib/services/mount-service', () => mounts)

import { DriveDurableObject, driveServing, serveInDrive } from './cloudflare-drive'
import { serveContainerCall } from './cloudflare-agent'
import type { Env } from '../index'

const object = (env = {} as Env) => {
  const abort = vi.fn()
  return { abort, drive: new DriveDurableObject({ id: { name: 'drive-1', toString: () => 'drive-1' }, abort, waitUntil: () => {} } as unknown as DurableObjectState, env) }
}
beforeEach(() => { vi.clearAllMocks(); app.serveInObject.mockImplementation(async () => new Response(String(kept.size))) })

describe('driveServing', () => {
  it('names the drive of a mount and of a drive page once each, and asks again for an unknown one', async () => {
    mounts.driveOfMount.mockResolvedValue('drive-1')
    mounts.existingDrive.mockResolvedValue(null)
    expect(await driveServing('/api/volumes/mount-1/docs/a.md')).toBe('drive-1')
    expect(await driveServing('/api/volumes/mount-1')).toBe('drive-1')
    expect(mounts.driveOfMount).toHaveBeenCalledExactlyOnceWith('mount-1')
    expect(await driveServing('/api/volume-definitions/missing/folders')).toBeNull()
    expect(await driveServing('/api/volume-definitions/missing/file')).toBeNull()
    expect(mounts.existingDrive).toHaveBeenCalledTimes(2)
  })

  it('leaves every other request where it arrived', async () => {
    for (const path of ['/api/volume-definitions', '/api/volume-definitions/d/access', '/api/volume-types/googledrive/folders', '/api/agents']) {
      expect(await driveServing(path)).toBeNull()
    }
    expect(mounts.driveOfMount).not.toHaveBeenCalled()
    expect(mounts.existingDrive).not.toHaveBeenCalled()
  })
})

describe('DriveDurableObject', () => {
  it('shares what it keeps between its requests, apart from another drive in the isolate', async () => {
    const [one, two] = [object().drive, object().drive]
    app.serveInObject.mockImplementation(async (request: Request) => {
      expect(requestLifetime()).toBeUndefined()
      kept.add(request.url)
      return new Response(String(kept.size))
    })
    const ask = async (drive: DriveDurableObject, path: string) => (await drive.fetch(new Request(`http://drive/${path}`))).text()
    expect([await ask(one, 'a'), await ask(one, 'b'), await ask(two, 'a')]).toEqual(['1', '2', '1'])
  })

  it('restarts for newer code only while it serves nothing', async () => {
    vi.useFakeTimers()
    const { drive, abort } = object({ VERSION: { id: 'v1', timestamp: '2026-12-01T00:00:00.000Z' } } as Env)
    let answer = (_response: Response) => {}
    app.serveInObject.mockImplementation(() => new Promise<Response>(resolve => { answer = resolve }))
    const upload = drive.fetch(new Request('http://drive/a'))
    await vi.waitFor(() => expect(app.serveInObject).toHaveBeenCalled())
    expect(drive.checkVersion('2026-12-02T00:00:00.000Z')).toBe(false)
    let body!: ReadableStreamDefaultController<Uint8Array>
    answer(new Response(new ReadableStream<Uint8Array>({ start: controller => { body = controller } })))
    const download = (await upload).arrayBuffer()
    expect(drive.checkVersion('2026-12-02T00:00:00.000Z')).toBe(false)
    body.enqueue(new Uint8Array([1, 2, 3]))
    body.close()
    expect((await download).byteLength).toBe(3)
    await vi.waitFor(() => expect(drive.checkVersion('2026-12-02T00:00:00.000Z')).toBe(true))
    vi.runAllTimers()
    expect(abort).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('serves nothing more once a caller leaves a download, and keeps its code when work arrives before a restart', async () => {
    vi.useFakeTimers()
    const { drive, abort } = object({ VERSION: { id: 'v1', timestamp: '2026-12-01T00:00:00.000Z' } } as Env)
    const cancelled = vi.fn()
    app.serveInObject.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ cancel: cancelled })))
    const left = await drive.fetch(new Request('http://drive/a'))
    await left.body!.cancel()
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled())
    await vi.waitFor(() => expect(drive.checkVersion('2026-12-02T00:00:00.000Z')).toBe(true))
    app.serveInObject.mockImplementation(() => new Promise<Response>(() => {}))
    void drive.fetch(new Request('http://drive/b'))
    vi.runAllTimers()
    expect(abort).not.toHaveBeenCalled()
    vi.useRealTimers()
  })
})

describe('serveInDrive', () => {
  it('answers 503 when the object goes away, and tells the upload guard of an upload only', async () => {
    const env = { DRIVE: { getByName: () => ({ fetch: async () => { throw new Error('reset') } }) } } as unknown as Env
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const get = await serveInDrive(new Request('http://host/api/volumes/m/a.txt'), env, 'drive-1')
    expect(interrupted.noteInterruptedUpload).not.toHaveBeenCalled()
    const put = new Request('http://host/api/volumes/m/a.txt', { method: 'PUT', body: 'x' })
    expect([get.status, (await serveInDrive(put, env, 'drive-1')).status]).toEqual([503, 503])
    expect(interrupted.noteInterruptedUpload).toHaveBeenCalledExactlyOnceWith(put)
    error.mockRestore()
  })
})

describe("a container's call to the host", () => {
  it("goes to the drive's object for a mount, and stays in the Worker for anything else", async () => {
    mounts.driveOfMount.mockImplementation(async (id: string) => (id === 'mount-2' ? 'drive-2' : null))
    const getByName = vi.fn((_name: string) => ({ fetch: async () => new Response('drive') }))
    const env = { DRIVE: { getByName } } as unknown as Env
    const call = async (path: string) => (await serveContainerCall(new Request(`http://host.internal${path}`), env, 'container')).text()
    expect(await call('/api/volumes/mount-2/docs')).toBe('drive')
    expect(getByName).toHaveBeenCalledExactlyOnceWith('drive-2')
    expect(await call('/api/volumes/unknown/docs')).toBe('worker')
    expect(await call('/api/agents')).toBe('worker')
    expect(getByName).toHaveBeenCalledTimes(1)
  })
})
