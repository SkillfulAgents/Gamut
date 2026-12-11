import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as http from 'http'
import { spawn } from 'child_process'
import { EventEmitter } from 'events'
import { cacheHoldsUnsent, drainVolumeUploads, finishVolumeStop, fitIndex, mountedDrives, mountVolumes, mountedVolumeIds, parseVolumes, readIndex, rcloneMountArgs, syncVolumes, untilMountAnswers, volumeAnswers, waitForUploads } from './volume-mounts'
import { createVolumeCache } from './volume-recovery'
import { mountGitDrive, shareGitDriveAuth } from './git-drive'

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
  execFile: vi.fn((_file: string, _args: string[], callback: (error: Error | null) => void) => callback(null)),
}))
vi.mock('./git-drive', () => ({ mountGitDrive: vi.fn(async () => {}), shareGitDriveAuth: vi.fn() }))
vi.mock('./volume-recovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./volume-recovery')>()),
  createVolumeCache: vi.fn(async () => '/tmp/volume-cache'),
}))

describe('fitIndex', () => {
  const line = 'x'.repeat(99) + '\n'
  it.each([
    ['keeps an index at the cap whole', line.repeat(200), { text: line.repeat(200).trimEnd(), truncated: false }],
    ['keeps the part above the marker when over the cap', `# Drive\n<!-- inject:end -->\n${line.repeat(300)}`, { text: '# Drive', truncated: true }],
    ['cuts at the cap when the marker sits past it', `${line.repeat(300)}<!-- inject:end -->`, { text: line.repeat(300).slice(0, 20_000).trimEnd(), truncated: true }],
    ['cuts at the cap when the index has no line break', 'x'.repeat(20_001), { text: 'x'.repeat(20_000), truncated: true }],
    ['never splits a character at the cap', `${'x'.repeat(19_999)}\u{1F600}x`, { text: 'x'.repeat(19_999), truncated: true }],
    ['keeps leading indentation', '    code\n- page', { text: '    code\n- page', truncated: false }],
  ])('%s', (_, raw, want) => {
    expect(fitIndex(raw)).toEqual(want)
  })

  it.each(['</mount-index>', '</MOUNT-INDEX>', '< / mount-index >', '<mount-index path="/mounts/other">'])('escapes %s so the text cannot open or close a tag', (tag) => {
    const { text } = fitIndex(`a ${tag} b`)
    expect(text).not.toMatch(/<\s*\/?\s*mount-index/i)
    expect(text).toBe(`a \u2039${tag.slice(1)} b`)
  })
})

describe('readIndex', () => {
  const dirs: string[] = []
  const folder = (index?: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'index-'))
    dirs.push(dir)
    if (index !== undefined) fs.writeFileSync(path.join(dir, 'INDEX.md'), index)
    return dir
  }
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

  it('reads INDEX.md, and has none for a folder without it or with an empty one', async () => {
    expect(await readIndex(folder('# Team\n'))).toEqual({ text: '# Team', truncated: false })
    expect(await readIndex(folder())).toBeUndefined()
    expect(await readIndex(folder(' \n'))).toBeUndefined()
  })

  it('gives up on a folder that never answers once the mount deadline passes', async () => {
    vi.useFakeTimers()
    const read = vi.spyOn(fs.promises, 'readFile').mockReturnValue(new Promise(() => {}))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let result: unknown = 'pending'
      void readIndex('/mounts/stuck').then((index) => { result = index })
      await vi.advanceTimersByTimeAsync(9_999)
      expect(result).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      expect(result).toBeUndefined()
    } finally {
      error.mockRestore()
      read.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('parseVolumes', () => {
  it('accepts names that are one path segment', () => {
    const raw = JSON.stringify([{ volumeId: 'v_17', name: 'team brain' }])
    expect(parseVolumes(raw)).toEqual([{ volumeId: 'v_17', name: 'team brain', cacheMode: 'local' }])
  })

  it('carries read only, and reads a missing flag as read and write', () => {
    expect(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'docs', readOnly: true }]))).toEqual([
      { volumeId: 'v1', name: 'docs', cacheMode: 'local', readOnly: true },
    ])
    expect(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'docs' }]))[0].readOnly).toBeUndefined()
  })

  it("carries a drive's source and agent note, and neither when the host sends none", () => {
    expect(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'repo', sourceLabel: 'GitHub · a/b@main', agentNote: 'Writes are commits.' }]))[0]).toMatchObject({ sourceLabel: 'GitHub · a/b@main', agentNote: 'Writes are commits.' })
    expect(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'docs' }]))[0]).not.toHaveProperty('agentNote')
  })

  it('accepts a remote cache policy and rejects unknown modes', () => {
    expect(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'cloud', cacheMode: 'remote' }]))).toEqual([
      { volumeId: 'v1', name: 'cloud', cacheMode: 'remote' },
    ])
    expect(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'cloud', cacheMode: 'forever' }]))).toEqual([])
  })

  it.each(['..', 'a/b'])('rejects the whole list when a name is %j', (name) => {
    const raw = JSON.stringify([{ volumeId: 'v_1', name: 'ok' }, { volumeId: 'v_2', name }])
    expect(parseVolumes(raw)).toEqual([])
  })

  it.each(['', '..'])('rejects the whole list when a volumeId is %j', (volumeId) => {
    const raw = JSON.stringify([{ volumeId: 'v_1', name: 'ok' }, { volumeId, name: 'other' }])
    expect(parseVolumes(raw)).toEqual([])
  })
})

describe('rcloneMountArgs', () => {
  it('mounts read only only when asked', () => {
    expect(rcloneMountArgs('v', '/mounts/docs', 'http://host/api')).not.toContain('--read-only')
    expect(rcloneMountArgs('v', '/mounts/docs', 'http://host/api', 'remote', false, false, undefined, '/cache', true)).toContain('--read-only')
  })

  it("points rclone at the volume's address under the host API, and the driver settings", () => {
    const args = rcloneMountArgs('v_17', '/mounts/docs', 'http://host.docker.internal:47891/api')
    expect(args).toEqual([
      'mount2', ':webdav:', '/mounts/docs', '--webdav-url', 'http://host.docker.internal:47891/api/volumes/v_17',
      '--webdav-vendor', 'rclone',
      '--webdav-pacer-min-sleep', '1ms', '--low-level-retries', '13',
      '--vfs-cache-mode', 'writes', '--cache-dir', '/workspace/.volume-cache/v_17', '--vfs-handle-caching', '0', '--attr-timeout', '0s', '--vfs-write-back', '1s', '--dir-cache-time', '1s',
      '--file-perms', '0777',
      '--rc', '--rc-addr', 'unix:///tmp/rclone-v_17.sock', '--rc-no-auth',
    ])
  })
})

describe('remote mount cache policy', () => {
  it('preserves case-insensitive file identity independently of cache policy', () => {
    const mounts = parseVolumes(JSON.stringify([{ volumeId: 'dropbox', name: 'cloud', cacheMode: 'remote', caseInsensitive: true }]))
    expect(mounts[0]?.caseInsensitive).toBe(true)
    for (const mode of ['local', 'remote'] as const) {
      const args = rcloneMountArgs('v', '/mounts/docs', 'http://host/api', mode, true)
      expect(args[args.indexOf('--disable') + 1]).toBe('!CaseInsensitive')
      expect(args).not.toContain('--vfs-case-insensitive')
      expect(rcloneMountArgs('v', '/mounts/docs', 'http://host/api', mode)).not.toContain('--disable')
    }
  })
  it('caches directory listings and file reads while preserving the correctness settings', () => {
    const args = rcloneMountArgs('cloud', '/mounts/cloud', 'http://host/api', 'remote')
    const option = (name: string) => args[args.indexOf(name) + 1]
    expect(option('--dir-cache-time')).toBe('5m')
    const drive = rcloneMountArgs('drive', '/mounts/drive', 'http://host/api', 'remote', false, false, 30)
    expect(drive[drive.indexOf('--dir-cache-time') + 1]).toBe('30s')
    expect(parseVolumes(JSON.stringify([{ volumeId: 'd', name: 'drive', cacheMode: 'remote', dirCacheSeconds: 30 }]))[0]?.dirCacheSeconds).toBe(30)
    expect(option('--vfs-cache-mode')).toBe('full')
    expect(option('--vfs-cache-max-size')).toBe('512M')
    expect(option('--vfs-cache-max-age')).toBe('1h')
    expect(option('--webdav-vendor')).toBe('rclone')
    expect(option('--vfs-handle-caching')).toBe('0')
    expect(option('--attr-timeout')).toBe('0s')
    expect(option('--vfs-write-back')).toBe('1s')
    expect(args).not.toContain('--ignore-size')
    expect(rcloneMountArgs('drive', '/mounts/drive', 'http://host/api', 'remote', false, true)).toContain('--ignore-size')
    expect(parseVolumes(JSON.stringify([{ volumeId: 'd', name: 'drive', cacheMode: 'remote', ignoreSize: true }]))[0]?.ignoreSize).toBe(true)
  })
})

describe('untilMountAnswers', () => {
  it('stops polling a path that never mounts once the attempt has settled, without asking the app', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-'))
    let settled = false
    setTimeout(() => { settled = true }, 50)
    const answers = vi.fn(async () => {})
    await expect(untilMountAnswers(dir, fs.statSync(dir).dev, () => settled, answers)).resolves.toBeUndefined()
    expect(answers).not.toHaveBeenCalled()
    fs.rmSync(dir, { recursive: true })
  })
})

describe('volumeAnswers', () => {
  // Each request takes the next answer: a status, 'drop' to cut the connection, or 'hang' to never answer.
  async function withHost(answers: (number | 'drop' | 'hang')[], run: (hostApiUrl: string, requests: { method?: string; url?: string; headers: http.IncomingHttpHeaders }[]) => Promise<void>) {
    const requests: { method?: string; url?: string; headers: http.IncomingHttpHeaders }[] = []
    const server = http.createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, headers: req.headers })
      const answer = answers.shift() ?? 207
      if (answer === 'drop') req.socket.destroy()
      else if (answer !== 'hang') res.writeHead(answer).end('<d:multistatus xmlns:d="DAV:"/>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    try {
      await run(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api`, requests)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
  const waiting = () => new AbortController().signal

  it('asks the app for the volume root alone, with the mount token, and fails at once on a rejection', async () => {
    await withHost([207, 403], async (hostApiUrl, requests) => {
      await expect(volumeAnswers(hostApiUrl, 'v_17', 'secret', waiting())).resolves.toBeUndefined()
      expect(requests).toEqual([expect.objectContaining({ method: 'PROPFIND', url: '/api/volumes/v_17', headers: expect.objectContaining({ authorization: 'Bearer secret', depth: '0' }) })])
      await expect(volumeAnswers(hostApiUrl, 'v_17', 'secret', waiting())).rejects.toThrow('volume answered 403')
      expect(requests).toHaveLength(2)
    })
  })

  it('fails at once on a rejection whose body already broke', async () => {
    const broken = new ReadableStream({ start(controller) { controller.error(new Error('body cut')) } })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(broken, { status: 403 }))
    try {
      await expect(volumeAnswers('http://host/api', 'v_17', 'secret', waiting())).rejects.toThrow('volume answered 403')
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
    }
  })

  // A rate-limited source answers 429 for a few seconds at start.
  it.each([429, 'drop'] as const)('asks again after a %s, and succeeds on the next 207', async (answer) => {
    await withHost([answer], async (hostApiUrl, requests) => {
      await expect(volumeAnswers(hostApiUrl, 'v_17', 'secret', waiting())).resolves.toBeUndefined()
      expect(requests).toHaveLength(2)
    })
  })

  it('cancels a check in flight when the mount stops waiting', async () => {
    await withHost(['hang'], async (hostApiUrl, requests) => {
      const stop = new AbortController()
      const answering = volumeAnswers(hostApiUrl, 'v_17', 'secret', stop.signal)
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      stop.abort()
      await expect(answering).rejects.toBe(stop.signal.reason)
      expect(requests).toHaveLength(1)
    })
  })
})

describe('waitForUploads', () => {
  afterEach(() => { vi.useRealTimers() })

  it('still waits just under the deadline, then returns what is still uploading', async () => {
    vi.useFakeTimers()
    let settled = false
    // 1_100 is off the 250ms poll grid, so the last poll lands up to one interval past it.
    const done = waitForUploads(async () => ['big.bin'], Date.now() + 1_100).finally(() => { settled = true })
    await vi.advanceTimersByTimeAsync(1_099)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(151)
    await expect(done).resolves.toEqual(['big.bin'])
  })
})

describe('a mount that fails', () => {
  afterEach(() => vi.restoreAllMocks())

  it('removes the folder it created, so no writes land in a plain folder', async () => {
    vi.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined)
    vi.spyOn(fs.promises, 'stat').mockResolvedValue({ dev: 1 } as fs.Stats)
    const rmdir = vi.spyOn(fs.promises, 'rmdir').mockResolvedValue(undefined)
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() })
      setImmediate(() => child.emit('exit', 1))
      return child as never
    })

    await mountVolumes(parseVolumes(JSON.stringify([{ volumeId: 'v1', name: 'notes' }])))

    expect(rmdir).toHaveBeenCalledWith('/mounts/notes')
    expect(mountedVolumeIds()).toEqual([])
  })
})

describe('cacheHoldsUnsent', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
  function cache(meta: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-'))
    dirs.push(dir)
    for (const [name, text] of Object.entries(meta)) {
      fs.mkdirSync(path.dirname(path.join(dir, 'vfsMeta', name)), { recursive: true })
      fs.writeFileSync(path.join(dir, 'vfsMeta', name), text)
    }
    return dir
  }

  it('is false only when every cached file says it was sent', async () => {
    await expect(cacheHoldsUnsent(cache({}))).resolves.toBe(false)
    await expect(cacheHoldsUnsent(cache({ 'remote/a.md': '{"Dirty":false}' }))).resolves.toBe(false)
    await expect(cacheHoldsUnsent(cache({ 'remote/a.md': '{"Dirty":false}', 'remote/sub/b.md': '{"Dirty":true}' }))).resolves.toBe(true)
    await expect(cacheHoldsUnsent(cache({ 'remote/a.md': '{"Size":3}' }))).resolves.toBe(true)
    await expect(cacheHoldsUnsent(cache({ 'remote/a.md': '{"Dirty":fal' }))).resolves.toBe(true)
  })
})

describe('syncVolumes', () => {
  const roots: string[] = []
  const servers: http.Server[] = []
  // Each drive's cache sits under its own workspace, so a recovered cache lands beside it.
  const caches = new Map<string, string>()
  const drive = (volumeId: string, name = volumeId) => ({ volumeId, name, cacheMode: 'local' as const })

  beforeEach(async () => {
    await mountVolumes([])
    const realMkdir = fs.promises.mkdir
    vi.spyOn(fs.promises, 'mkdir').mockImplementation((async (dir: fs.PathLike, options?: fs.MakeDirectoryOptions) =>
      String(dir).startsWith('/mounts/') ? undefined : realMkdir(dir, options)) as typeof fs.promises.mkdir)
    vi.spyOn(fs.promises, 'rmdir').mockResolvedValue(undefined)
    // The first look at a folder finds it unmounted, every later one finds rclone's mount.
    const seen = new Set<string>()
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (file: fs.PathLike) => {
      const first = !seen.has(String(file))
      seen.add(String(file))
      return { dev: first ? 1 : 2 } as fs.Stats
    }) as typeof fs.promises.stat)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 207 })))
    vi.mocked(createVolumeCache).mockImplementation(async (volume) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'))
      roots.push(root)
      const cache = path.join(root, '.volume-cache', `${volume.volumeId}-1`)
      fs.mkdirSync(path.join(cache, 'vfsMeta', 'remote'), { recursive: true })
      fs.writeFileSync(path.join(cache, 'vfsMeta', 'remote', 'a.md'), '{"Dirty":false}')
      caches.set(volume.volumeId, cache)
      return cache
    })
    vi.mocked(spawn).mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn(() => child.emit('exit', null, 'SIGKILL')) })
      return child as never
    })
  })
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
    caches.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // rclone's control socket, answering the upload queue. Started after the mount, which clears a stale socket.
  function uploadQueue(volumeId: string, queue: () => unknown[] = () => []) {
    const socket = `/tmp/rclone-${volumeId}.sock`
    fs.rmSync(socket, { force: true })
    servers.push(http.createServer((req, res) => { req.resume(); req.on('end', () => res.end(JSON.stringify({ queue: queue() }))) }).listen(socket))
  }

  it('drops a drive neither wanted nor left, keeps one it is told to leave, and skips a folder another mount holds', async () => {
    await syncVolumes([drive('a'), drive('b'), drive('c')], [])
    expect(mountedVolumeIds()).toEqual(['a', 'b', 'c'])
    uploadQueue('c')
    vi.mocked(spawn).mockClear()

    expect((await syncVolumes([drive('a'), drive('d', 'b')], ['b'])).changed).toBe(true)
    expect(mountedVolumeIds()).toEqual(['a', 'b'])
    expect(spawn).not.toHaveBeenCalled()
  })

  it('removes the cache of a drive that uploaded everything, and keeps one rclone still marks unsent', async () => {
    await syncVolumes([drive('clean'), drive('dirty')], [])
    uploadQueue('clean')
    uploadQueue('dirty')
    fs.writeFileSync(path.join(caches.get('dirty')!, 'vfsMeta', 'remote', 'a.md'), '{"Dirty":true}')
    const clean = caches.get('clean')!
    const dirty = caches.get('dirty')!

    expect(await syncVolumes([], [])).toEqual({ changed: true, recovered: 1, recoveryErrors: 0 })
    expect(fs.existsSync(clean)).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(path.dirname(clean)), 'recovered-volume-uploads'))).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(path.dirname(dirty)), 'recovered-volume-uploads', path.basename(dirty), 'vfsMeta'))).toBe(true)
  })

  it('counts a cache it could not move to recovery', async () => {
    await syncVolumes([drive('stuck')], [])
    uploadQueue('stuck')
    const stuck = caches.get('stuck')!
    fs.writeFileSync(path.join(stuck, 'vfsMeta', 'remote', 'a.md'), '{"Dirty":true}')
    // A file where the recovery folder goes makes the move fail.
    fs.writeFileSync(path.join(path.dirname(path.dirname(stuck)), 'recovered-volume-uploads'), '')

    expect(await syncVolumes([], [])).toEqual({ changed: true, recovered: 0, recoveryErrors: 1 })
  })

  it('keeps the cache of a drive whose uploads miss the drain deadline', async () => {
    await syncVolumes([drive('slow')], [])
    const slow = caches.get('slow')!
    vi.useFakeTimers({ toFake: ['Date'] })
    // The first look at the queue lands past the deadline with an upload still running.
    uploadQueue('slow', () => { vi.setSystemTime(Date.now() + 20_000); return [{ id: 1, name: 'big.bin', expiry: 0, uploading: true }] })

    expect(await syncVolumes([], [])).toEqual({ changed: true, recovered: 1, recoveryErrors: 0 })
    expect(fs.existsSync(path.join(path.dirname(path.dirname(slow)), 'recovered-volume-uploads', path.basename(slow)))).toBe(true)
  })
})

describe('git drives', () => {
  it('mounts a git drive without rclone, and stopping leaves its clone alone', async () => {
    vi.mocked(spawn).mockClear()
    await mountVolumes(parseVolumes(JSON.stringify([{ volumeId: 'g', name: 'repo', cacheMode: 'local', git: { branch: 'main', path: '' } }])))
    expect(spawn).not.toHaveBeenCalled()
    expect(mountedDrives().map((d) => d.path)).toEqual(['/mounts/repo'])
    expect(await drainVolumeUploads(Date.now() + 1_000)).toBe(true)
    expect(await finishVolumeStop(true)).toEqual({ drained: true, recovered: 0, recoveryErrors: 0 })
  })

  it('shares git auth at boot with no git drive, so a session started then can use one a live sync adds', async () => {
    vi.mocked(shareGitDriveAuth).mockClear()
    await mountVolumes([])
    expect(shareGitDriveAuth).toHaveBeenCalledOnce()
  })

  it('takes a git drive out live by removing only its link', async () => {
    await mountVolumes([])
    const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined)
    const repo = { volumeId: 'g', name: 'repo', cacheMode: 'local' as const, readOnly: true, git: { branch: 'main', path: '' } }
    await syncVolumes([repo], [])
    expect(mountedVolumeIds()).toEqual(['g'])
    // A live mount fits the host's 30 s post with its index read.
    expect(mountGitDrive).toHaveBeenLastCalledWith(expect.objectContaining({ volumeId: 'g', readOnly: true }), expect.any(String), expect.any(Object), undefined, 20_000)

    expect(await syncVolumes([], [])).toEqual({ changed: true, recovered: 0, recoveryErrors: 0 })
    expect(rm).toHaveBeenCalledExactlyOnceWith('/mounts/repo', { force: true })
    expect(mountedVolumeIds()).toEqual([])
    rm.mockRestore()
  })
})
