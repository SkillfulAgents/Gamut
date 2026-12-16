import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setBlobStore } from '@shared/lib/blob-store/blob-store'
import { isGitType } from './objects'
import { infoRefs, receivePack, requestBody, uploadPack, type GitRepo } from './server'
import { gitStore } from './store'
import { DELIM, FLUSH, pkt, readPackets } from './pkt'

const memory = new Map<string, Uint8Array>()
setBlobStore({ get: async key => memory.get(key) ?? null, put: async (key, bytes) => { memory.set(key, bytes) }, delete: async key => { memory.delete(key) } })
const root = mkdtempSync(path.join(tmpdir(), 'git-server-'))
const env = { ...process.env, GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@x', GIT_CONFIG_NOSYSTEM: '1', HOME: root }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env }).toString().trim()
/** The server runs in this process, so anything that talks to it must not block the event loop. */
const remote = async (...args: string[]) => (await promisify(execFile)('git', args, { env })).stdout.trim()
let head: string | null = null
const published: [string, string][] = []
const repo: GitRepo = {
  branch: 'main', store: gitStore('d'),
  head: async () => head,
  publish: async (previous, next) => {
    published.push([previous, next])
    head = next
    return null
  },
}
async function storeObjects(source: string): Promise<void> {
  for (const sha of git(source, 'rev-list', '--objects', '--all').split('\n').map(entry => entry.split(' ')[0])) {
    const type = git(source, 'cat-file', '-t', sha)
    if (!isGitType(type)) throw new Error(type)
    await repo.store.put({ type, body: execFileSync('git', ['-C', source, 'cat-file', type, sha]) })
  }
}
let server: Server
let gzipped = 0
let url = ''

beforeAll(async () => {
  const source = path.join(root, 'source')
  git(root, 'init', '-q', '-b', 'main', source)
  writeFileSync(path.join(source, 'a.txt'), 'alpha\n')
  writeFileSync(path.join(source, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'first')
  await storeObjects(source)
  head = git(source, 'rev-parse', 'HEAD')
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.headers['content-encoding'] === 'gzip') gzipped++
    const body = requestBody(Buffer.concat(chunks), request.headers['content-encoding'], 20_000_000)
    const target = new URL(request.url ?? '', 'http://x')
    const answer = target.pathname.endsWith('/info/refs') ? await infoRefs(repo, target.searchParams.get('service') ?? '')
      : target.pathname.endsWith('/git-upload-pack') ? await uploadPack(repo, body)
        : await receivePack(repo, body)
    response.writeHead(answer.status, Object.fromEntries(answer.headers))
    response.end(Buffer.from(await answer.arrayBuffer()))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/drive`
})
afterAll(() => { server.close(); rmSync(root, { recursive: true, force: true }) })

describe('git server', () => {
  it('serves a blobless clone with lazy blobs, takes a merge push, and refuses a non-fast-forward', async () => {
    const clone = path.join(root, 'clone')
    await remote('-c', 'protocol.version=2', 'clone', '-q', '--filter=blob:none', url, clone)
    expect(readFileSync(path.join(clone, 'a.txt'), 'utf8')).toBe('alpha\n')
    expect(statSync(path.join(clone, 'run.sh')).mode & 0o111).toBeTruthy()

    writeFileSync(path.join(clone, 'b.txt'), 'beta\n')
    git(clone, 'add', '.')
    git(clone, 'commit', '-qm', 'second')
    await remote('-C', clone, 'push', '-q', 'origin', 'main')
    expect(head).toBe(git(clone, 'rev-parse', 'HEAD'))

    const other = path.join(root, 'other')
    await remote('clone', '-q', url, other)
    writeFileSync(path.join(other, 'c.txt'), 'gamma\n')
    git(other, 'add', '.')
    git(other, 'commit', '-qm', 'third')
    await remote('-C', other, 'push', '-q', 'origin', 'main')
    git(clone, 'commit', '-q', '--allow-empty', '-m', 'mine')
    await expect(remote('-C', clone, 'push', '-q', 'origin', 'main')).rejects.toThrow()
    await remote('-C', clone, 'pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main')
    expect(readFileSync(path.join(clone, 'c.txt'), 'utf8')).toBe('gamma\n')
    await remote('-C', clone, 'push', '-q', 'origin', 'main')
    expect(head).toBe(git(clone, 'rev-parse', 'HEAD'))
    expect(published).toHaveLength(3)
  })

  it('clones a history that reverts to an earlier tree whole, though the newest commit names that tree first', async () => {
    const source = path.join(root, 'revert')
    git(root, 'init', '-q', '-b', 'main', source)
    writeFileSync(path.join(source, 'x.txt'), 'x\n')
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'x')
    writeFileSync(path.join(source, 'y.txt'), 'y\n')
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'y')
    git(source, 'revert', '--no-edit', 'HEAD')
    await storeObjects(source)
    const before = head
    head = git(source, 'rev-parse', 'HEAD')
    const clone = path.join(root, 'revert-clone')
    await remote('-c', 'protocol.version=2', 'clone', '-q', url, clone)
    expect(readFileSync(path.join(clone, 'x.txt'), 'utf8')).toBe('x\n')
    head = before
  })

  it('serves a fetch git compressed, as a checkout of many files sends', async () => {
    const source = path.join(root, 'many')
    git(root, 'init', '-q', '-b', 'main', source)
    for (let i = 0; i < 40; i++) writeFileSync(path.join(source, `f${i}.txt`), `${i}\n`)
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'many')
    await storeObjects(source)
    const before = head
    head = git(source, 'rev-parse', 'HEAD')
    const clone = path.join(root, 'many-clone')
    const sent = gzipped
    await remote('-c', 'protocol.version=2', 'clone', '-q', '--filter=blob:none', url, clone)
    expect(gzipped).toBeGreaterThan(sent)
    expect(readFileSync(path.join(clone, 'f39.txt'), 'utf8')).toBe('39\n')
    head = before
  })

  it('serves a fetch past the bytes it holds, reading those files again as the pack reaches them', async () => {
    const source = path.join(root, 'large')
    git(root, 'init', '-q', '-b', 'main', source)
    const files = Array.from({ length: 20 }, () => randomBytes(1_000_000))
    files.forEach((bytes, i) => writeFileSync(path.join(source, `f${i}.bin`), bytes))
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'large')
    await storeObjects(source)
    const before = head
    head = git(source, 'rev-parse', 'HEAD')
    const clone = path.join(root, 'large-clone')
    await remote('-c', 'protocol.version=2', 'clone', '-q', '--filter=blob:none', url, clone)
    expect(files.every((bytes, i) => readFileSync(path.join(clone, `f${i}.bin`)).equals(bytes))).toBe(true)
    head = before
  })

  it('ends a fetch on git\'s error band when a file goes missing after the answer started', async () => {
    const source = path.join(root, 'cut')
    git(root, 'init', '-q', '-b', 'main', source)
    writeFileSync(path.join(source, 'gone.txt'), 'gone\n')
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'cut')
    await storeObjects(source)
    const commit = git(source, 'rev-parse', 'HEAD')
    const blob = git(source, 'rev-parse', 'HEAD:gone.txt')
    const before = head
    head = commit
    const answer = await uploadPack(repo, Buffer.concat([pkt('command=fetch\n'), DELIM, pkt(`want ${commit}\n`), pkt('done\n'), FLUSH]))
    const stored = memory.get(`git/d/${blob}`)!
    memory.delete(`git/d/${blob}`)
    const packets = readPackets(Buffer.from(await answer.arrayBuffer())).packets
    memory.set(`git/d/${blob}`, stored)
    head = before
    expect(packets.some(packet => typeof packet !== 'string' && packet[0] === 3)).toBe(true)
  })

  it('refuses a packet length that is not four hex digits, which would walk the parser backwards', () => {
    expect(() => readPackets(Buffer.from('-001abcd0000'))).toThrow('Malformed pkt-line')
    expect(() => readPackets(Buffer.from(' 00aabcd0000'))).toThrow('Malformed pkt-line')
  })
})
