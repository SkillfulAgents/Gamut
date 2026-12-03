import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { rmSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createWorkspaceService } from './cf-workspace-service.mjs'

type Stored = { text: string; mode?: string; mtime?: string; link?: string; removed?: boolean }

/** The store as the Worker and R2 answer it: one object per file at its path, and what is held beside the files. */
function fakeStore() {
  const files = new Map<string, Stored>()
  const held = new Map<string, Stored>()
  const state = { failSaves: 0 }
  const fetch = async (input: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> => {
    const { pathname } = new URL(input)
    const saved = /^\/(files|held)\/(.+)$/.exec(pathname)
    if (saved && init.method !== 'PUT') {
      const stored = files.get(decodeURIComponent(saved[2]))
      return stored ? new Response(stored.text) : new Response(null, { status: 404 })
    }
    if (!saved && pathname !== '/remove') return new Response(null, { status: 404 })
    if (state.failSaves > 0) {
      state.failSaves--
      return new Response('the store is away', { status: 503 })
    }
    if (!saved) {
      for (const key of (JSON.parse(String(init.body)) as { keys: string[] }).keys) files.delete(key)
      return new Response(null, { status: 204 })
    }
    const headers = init.headers ?? {}
    const text = init.body ? await new Response(init.body as ReadableStream).text() : ''
    if (headers['x-content-length'] !== undefined && text.length !== Number(headers['x-content-length'])) return new Response('the file changed since it was looked at', { status: 409 })
    const link = headers['x-link'] === undefined ? undefined : decodeURIComponent(headers['x-link'])
    ;(saved[1] === 'held' ? held : files).set(decodeURIComponent(saved[2]), { text, mode: headers['x-mode'], mtime: headers['x-mtime'], link, removed: headers['x-removed'] === '1' })
    return new Response(null, { status: 204 })
  }
  return { fetch, files, held, state }
}

/** The store with some requests answered by `answer`; the store answers a request it returns nothing for. */
function storeWith(answer: (input: string, init: { method?: string }) => Response | undefined | Promise<Response | undefined>) {
  const store = fakeStore()
  const fetch = async (input: string, init: Parameters<typeof store.fetch>[1] = {}): Promise<Response> => {
    const own = await answer(input, init)
    if (!own) return store.fetch(input, init)
    if (init.body && typeof init.body !== 'string') await new Response(init.body as ReadableStream).text()
    return own
  }
  return { ...store, fetch }
}

/** The agent's process, as far as the cf-workspace-server uses it. */
class FakeAgent extends EventEmitter {
  exitCode: number | null = null
  signalCode: string | null = null
  signals: string[] = []
  kill(signal: string): void {
    this.signals.push(signal)
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null))
  }
}

let root = ''
let server: http.Server | undefined
let service: ReturnType<typeof createWorkspaceService> | undefined

afterEach(async () => {
  service?.close()
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
  await rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function running(store = fakeStore(), mountCold?: (files: Array<{ path: string }>) => Promise<void>) {
  root = await mkdtemp(join(tmpdir(), 'cf-workspace-'))
  const agent = new FakeAgent()
  const exits: number[] = []
  service = createWorkspaceService({ workspace: root, store: 'http://workspace.internal', launch: () => agent, exit: (code: number) => void exits.push(code), mountCold, fetch: store.fetch as unknown as typeof fetch, batchMs: 20 })
  server = http.createServer(service.handle)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (path: string, body?: unknown) => fetch(`${origin}${path}`, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
  return { store, agent, exits, origin, post }
}

describe('the cf-workspace-server', () => {
  it('restores files, folders and links with their modes and times, and again after a restore that failed halfway', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    const { post } = await running(store)
    const changedAt = Date.UTC(2026, 9, 22, 12)
    const files = [
      { path: 'reports/q3.md', size: 11, mode: 0o600, mtimeMs: changedAt, kind: 'file' },
      { path: 'latest.md', size: 0, mode: 0o777, kind: 'symlink', target: 'reports/q3.md' },
      { path: 'drafts', size: 0, mode: 0o755, kind: 'dir' },
    ]

    expect((await post('/restore', { files })).status).toBe(200)
    // The link is there already: the second restore replaces it.
    expect((await post('/restore', { files })).status).toBe(200)

    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    const restored = await stat(join(root, 'reports/q3.md'))
    expect(restored.mode & 0o777).toBe(0o600)
    expect(restored.mtimeMs).toBe(changedAt)
    expect(await readlink(join(root, 'latest.md'))).toBe('reports/q3.md')
    expect((await lstat(join(root, 'drafts'))).isDirectory()).toBe(true)
  })

  it('leaves out a file whose bytes the store does not have, and restores the rest', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    const { post } = await running(store)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await post('/restore', { files: [
      { path: 'notes.md', size: 1, mode: 0o644, kind: 'file' },
      { path: 'reports/q3.md', size: 11, mode: 0o644, kind: 'file' },
    ] })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('restored 1 files; left out 1 whose bytes are missing')
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    await expect(lstat(join(root, 'notes.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('leaves in the store the files the restore names as cold, and copies the others', async () => {
    const store = fakeStore()
    store.files.set('reports/q3.md', { text: '# Q3 report' })
    store.files.set('notes.md', { text: '# Notes' })
    const video = 'the bytes of a launch video'
    const changedAt = Date.UTC(2026, 9, 22, 12)
    // The mount, as far as the server sees it: the cold files are at their paths.
    const mounted: string[] = []
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        mounted.push(file.path)
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video)
      }
    })

    const response = await post('/restore', { cold: ['media/launch.mp4'], files: [
      { path: 'media/launch.mp4', size: video.length, mode: 0o600, mtimeMs: changedAt, kind: 'file' },
      { path: 'reports/q3.md', size: 11, mode: 0o644, kind: 'file' },
      { path: 'notes.md', size: 7, mode: 0o644, kind: 'file' },
      { path: 'drafts', size: 0, mode: 0o755, kind: 'dir' },
    ] })

    expect(await response.text()).toBe('restored 3 files; kept 1 in the store')
    expect(mounted).toEqual(['media/launch.mp4'])
    expect(await readFile(join(root, 'reports/q3.md'), 'utf8')).toBe('# Q3 report')
    const cold = await stat(join(root, 'media/launch.mp4'))
    expect([cold.mode & 0o777, cold.mtimeMs]).toEqual([0o600, changedAt])
    // A save finds every restored file as it is saved: nothing is stored again, and the cold file is not read.
    await post('/launch')
    await post('/save')
    expect([...store.files.keys()].filter((key) => !key.endsWith('/'))).toEqual(['reports/q3.md', 'notes.md'])
    expect(store.files.get('notes.md')?.mode).toBeUndefined()
    expect(store.held.size).toBe(0)
  })

  it('leaves a cold file as the mount shows it when that is its saved mode, and its saved time to the second', async () => {
    const video = 'the bytes of a launch video'
    const shownAt = Date.UTC(2026, 9, 22, 12)
    const store = fakeStore()
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video, { mode: 0o644 })
        await utimes(join(root, file.path), new Date(), new Date(shownAt))
      }
    })

    await post('/restore', { cold: ['media/launch.mp4'], files: [{ path: 'media/launch.mp4', size: video.length, mode: 0o644, mtimeMs: shownAt + 123, kind: 'file' }] })

    // Not set: a time that was set would read back with its milliseconds.
    expect((await stat(join(root, 'media/launch.mp4'))).mtimeMs).toBe(shownAt)
    await post('/launch')
    await post('/save')
    expect(store.held.size).toBe(0)
  })

  it('saves only once the agent is launched, and launches it once', async () => {
    const { post, origin, store } = await running()
    expect((await post('/save')).status).toBe(409)
    expect(await (await fetch(`${origin}/state`)).json()).toEqual({ launched: false })

    await post('/launch')
    await post('/launch')
    expect(await (await fetch(`${origin}/state`)).json()).toEqual({ launched: true })

    await writeFile(join(root, 'notes.md'), 'call Dana')
    expect(await (await post('/save')).text()).toBe('1 stored, 0 removed')
    expect(store.files.get('notes.md')?.text).toBe('call Dana')
  })

  it('saves a change a moment after it happens, at its path with its mode and time, and removes what was removed', async () => {
    const { post, store } = await running()
    await post('/launch')

    await mkdir(join(root, 'reports'))
    await writeFile(join(root, 'reports/q3.md'), '# Q3 report')
    await chmod(join(root, 'reports/q3.md'), 0o600)

    await vi.waitFor(() => expect(store.files.get('reports/q3.md')).toMatchObject({ text: '# Q3 report', mode: '600' }), { timeout: 5_000 })
    expect(Number(store.files.get('reports/q3.md')?.mtime)).toBe(Math.round((await stat(join(root, 'reports/q3.md'))).mtimeMs))
    // The folder is an entry of its own, which keeps its mode.
    expect(store.files.get('reports/')?.mode).toBe(((await stat(join(root, 'reports'))).mode & 0o777).toString(8))

    await rm(join(root, 'reports'), { recursive: true })
    await vi.waitFor(() => expect(store.files.size).toBe(0), { timeout: 5_000 })
  })

  it('saves a link with its target', async () => {
    const { post, store } = await running()
    await post('/launch')
    await writeFile(join(root, 'q3.md'), '# Q3 report')
    const { symlink } = await import('node:fs/promises')
    await symlink('q3.md', join(root, 'latest.md'))

    await vi.waitFor(() => expect(store.files.get('latest.md')).toMatchObject({ text: '', link: 'q3.md' }), { timeout: 5_000 })
  })

  it('removes the file where a folder is now, and what was under a folder that is a file now', async () => {
    const { post, store } = await running()
    await post('/launch')
    await writeFile(join(root, 'plan'), 'one file')
    await mkdir(join(root, 'notes'))
    await writeFile(join(root, 'notes/monday.md'), 'call Dana')
    await post('/save')
    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md', 'plan'])

    await rm(join(root, 'plan'))
    await mkdir(join(root, 'plan'))
    await writeFile(join(root, 'plan/week.md'), 'ship the report')
    await rm(join(root, 'notes'), { recursive: true })
    await writeFile(join(root, 'notes'), 'now a file')
    await post('/save')

    expect([...store.files.keys()].sort()).toEqual(['notes', 'plan/', 'plan/week.md'])
    expect(store.files.get('notes')?.text).toBe('now a file')
  })

  it('saves a folder that became a file a moment after it happens, when the events also name what was under it', async () => {
    const { post, store } = await running()
    await post('/launch')
    await mkdir(join(root, 'notes/2026'), { recursive: true })
    await writeFile(join(root, 'notes/2026/monday.md'), 'call Dana')
    await vi.waitFor(() => expect(store.files.has('notes/2026/monday.md')).toBe(true), { timeout: 5_000 })

    await rm(join(root, 'notes'), { recursive: true })
    await writeFile(join(root, 'notes'), 'now a file')

    await vi.waitFor(() => expect([...store.files.keys()]).toEqual(['notes']), { timeout: 5_000 })
    expect(store.files.get('notes')?.text).toBe('now a file')
  })

  it('stores a moved file at its new path before it removes the old one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store } = await running()
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await post('/save')

    // The store is away for the first request of the save: the new path is not stored, and the old one stays.
    store.state.failSaves = 1
    await rename(join(root, 'draft.md'), join(root, 'q3.md'))
    expect((await post('/save')).status).toBe(500)
    expect([...store.files.keys()]).toEqual(['draft.md'])

    await vi.waitFor(() => expect([...store.files.keys()]).toEqual(['q3.md']), { timeout: 5_000 })
  })

  it('holds a change at the path of a cold file beside it: the mount still reads the file there', async () => {
    const video = 'the bytes of a launch video'
    const store = fakeStore()
    store.files.set('media/launch.mp4', { text: video })
    const { post } = await running(store, async (files) => {
      for (const file of files) {
        await mkdir(dirname(join(root, file.path)), { recursive: true })
        await writeFile(join(root, file.path), video)
      }
    })
    await post('/restore', { cold: ['media/launch.mp4'], files: [{ path: 'media/launch.mp4', size: video.length, mode: 0o644, kind: 'file' }] })
    await post('/launch')

    // Moved: the bytes go to the new path, and the old path's removal waits.
    await rename(join(root, 'media/launch.mp4'), join(root, 'media/first-cut.mp4'))
    await post('/save')
    expect(store.files.get('media/first-cut.mp4')?.text).toBe(video)
    expect(store.files.get('media/launch.mp4')?.text).toBe(video)
    expect(store.held.get('media/launch.mp4')).toMatchObject({ removed: true })

    // A new file at the old path waits too.
    await writeFile(join(root, 'media/launch.mp4'), 'the final cut')
    await post('/save')
    expect(store.files.get('media/launch.mp4')?.text).toBe(video)
    expect(store.held.get('media/launch.mp4')).toMatchObject({ text: 'the final cut', removed: false })
  })

  it('tries a save again after the store failed it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store } = await running()
    await post('/launch')
    store.state.failSaves = 1

    await writeFile(join(root, 'notes.md'), 'call Dana')

    await vi.waitFor(() => expect(store.files.has('notes.md')).toBe(true), { timeout: 5_000 })
  })

  it('on a stop, stops the agent, saves the last changes, and only then exits', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store, agent, exits } = await running()
    await post('/launch')
    // The first save fails, so the change is seen and still waiting when the stop comes.
    store.state.failSaves = 1
    await writeFile(join(root, 'last-words.md'), 'saved on the way out')
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5_000 })

    service!.stop('SIGTERM')
    // A second signal changes nothing.
    service!.stop('SIGTERM')

    await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 5_000 })
    expect(agent.signals).toEqual(['SIGTERM'])
    expect(store.files.get('last-words.md')?.text).toBe('saved on the way out')
  })

  it('saves the last changes before it exits when the agent ends by itself', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { post, store, agent, exits } = await running()
    await post('/launch')
    // The first save fails, so the change is seen and still waiting when the agent ends.
    store.state.failSaves = 1
    await writeFile(join(root, 'last-words.md'), 'written right before the crash')
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5_000 })

    agent.exitCode = 1
    agent.emit('exit', 1)

    await vi.waitFor(() => expect(exits).toEqual([1]), { timeout: 5_000 })
    expect(store.files.get('last-words.md')?.text).toBe('written right before the crash')
  })

  it('says what it could not save, and exits with an error, when the store still fails after the agent stopped', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let refusals = 0
    const store = storeWith((input, init) => {
      if (init.method !== 'PUT' || !input.endsWith('/files/export.bin')) return undefined
      refusals++
      return new Response('the file changed since it was looked at', { status: 409 })
    })
    const { post, exits } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'export.bin'), 'bytes the store never keeps')
    await vi.waitFor(() => expect(refusals).toBeGreaterThan(0), { timeout: 5_000 })

    service!.stop('SIGTERM')

    await vi.waitFor(() => expect(exits).toEqual([1]), { timeout: 5_000 })
    expect(logged).toHaveBeenCalledWith('[cf-workspace-server] saving the last changes failed:', expect.objectContaining({ message: expect.stringContaining('export.bin') }))
  })

  it('fails the save before a stop when the store did not keep a file that has not changed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && input.endsWith('/files/notes.md') ? new Response('the file changed since it was looked at', { status: 409 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'notes.md'), 'call Dana')

    const response = await post('/save')

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('notes.md')
  })

  it('keeps a folder in the store until the file that replaces it is stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let away = false
    const store = storeWith((input, init) => (away && init.method === 'PUT' && input.endsWith('/files/notes') ? new Response('the store is away', { status: 503 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await mkdir(join(root, 'notes'))
    await writeFile(join(root, 'notes/monday.md'), 'call Dana')
    await post('/save')
    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md'])

    away = true
    // In one step, so that no save sees the folder gone with nothing in its place.
    rmSync(join(root, 'notes'), { recursive: true })
    writeFileSync(join(root, 'notes'), 'now a file')
    expect((await post('/save')).status).toBe(500)
    expect([...store.files.keys()].sort()).toEqual(['notes/', 'notes/monday.md'])

    away = false
    await vi.waitFor(() => expect([...store.files.keys()]).toEqual(['notes']), { timeout: 5_000 })
    expect(store.files.get('notes')?.text).toBe('now a file')
  })

  it('keeps a moved file at its old path in the store when the store cannot hold its new path', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = storeWith((input, init) => (init.method === 'PUT' && input.endsWith('/files/archive/q3.md') ? new Response('the path is too long to save', { status: 400 }) : undefined))
    const { post } = await running(store)
    await post('/launch')
    await writeFile(join(root, 'draft.md'), '# Q3 report')
    await mkdir(join(root, 'archive'))
    await post('/save')

    await rename(join(root, 'draft.md'), join(root, 'archive/q3.md'))
    expect((await post('/save')).status).toBe(200)
    expect(store.files.get('draft.md')?.text).toBe('# Q3 report')

    // A later save does not remove it either.
    expect((await post('/save')).status).toBe(200)
    expect([...store.files.keys()].sort()).toEqual(['archive/', 'draft.md'])
  })

  it('waits for the uploads of a save that failed before it saves again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let failed = false
    let uploads = 0
    let uploading = 0
    let overlapped = false
    const store = storeWith(async (input, init) => {
      if (init.method !== 'PUT') return undefined
      if (input.endsWith('/files/notes.md') && !failed) {
        failed = true
        return new Response('the store is away', { status: 503 })
      }
      if (!input.endsWith('/files/report.md')) return undefined
      overlapped ||= uploading > 0
      uploading++
      // The first upload is still on its way when the save it belongs to has failed.
      if (uploads++ === 0) await new Promise((resolve) => setTimeout(resolve, 300))
      uploading--
      return undefined
    })
    const { post } = await running(store)
    await post('/launch')
    writeFileSync(join(root, 'notes.md'), 'call Dana')
    writeFileSync(join(root, 'report.md'), '# Q3 report')

    await vi.waitFor(() => expect([...store.files.keys()].sort()).toEqual(['notes.md', 'report.md']), { timeout: 5_000 })
    expect(overlapped).toBe(false)
  })

  it('exits at once on a stop before the agent was launched', async () => {
    const { exits } = await running()
    service!.stop('SIGTERM')
    expect(exits).toEqual([0])
  })
})

describe('the cf-workspace-server appending to a file', () => {
  const append = (origin: string, path: string, body: string) => fetch(`${origin}/append?path=${encodeURIComponent(path)}`, { method: 'POST', body })

  it('appends to the end of a file, makes it and its folders when missing, and refuses a folder or a path outside the workspace', async () => {
    const { origin } = await running()
    await writeFile(join(root, 'session.jsonl'), '{"turn":1}\n')

    expect((await append(origin, 'session.jsonl', '{"turn":2}\n')).status).toBe(200)
    expect(await readFile(join(root, 'session.jsonl'), 'utf8')).toBe('{"turn":1}\n{"turn":2}\n')

    expect((await append(origin, 'voice/2026/notes.txt', 'hello')).status).toBe(200)
    expect(await readFile(join(root, 'voice/2026/notes.txt'), 'utf8')).toBe('hello')

    expect((await append(origin, 'voice', 'x')).status).toBe(409)
    expect((await append(origin, '../outside.txt', 'x')).status).toBe(400)
  })

  it('keeps every line of appends made at the same time', async () => {
    const { origin } = await running()
    const lines = Array.from({ length: 20 }, (_, i) => `{"line":${i}}\n`)

    await Promise.all(lines.map((line) => append(origin, 'session.jsonl', line)))

    const saved = (await readFile(join(root, 'session.jsonl'), 'utf8')).split('\n').filter(Boolean)
    expect(saved.sort()).toEqual(lines.map((line) => line.trim()).sort())
  })
})
