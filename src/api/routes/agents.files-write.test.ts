import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentLocks } from '@shared/lib/agent-actor/agent-locks'
import { LocalFileOps } from '@shared/lib/agent-actor/local-file-ops'
import agents from './agents'

let role = 'user'
let guest = false
let root: string
const files = new LocalFileOps(() => root, { confinement: 'path' })
const locks = new AgentLocks()
vi.mock('@shared/lib/db', () => ({ db: {} }))
vi.mock('@shared/lib/auth/mode', async importOriginal => ({
  ...await importOriginal<typeof import('@shared/lib/auth/mode')>(),
  isAuthMode: () => true,
}))
vi.mock('@shared/lib/auth/index', () => ({
  getAuth: () => ({ api: { getSession: async () => ({
    response: guest ? null : { user: { id: 'member' }, session: {} }, headers: new Headers(),
  }) } }),
}))
vi.mock('@shared/lib/meeting-integrations/participant-credential', async importOriginal => ({
  ...await importOriginal<typeof import('@shared/lib/meeting-integrations/participant-credential')>(),
  authenticateMeetingParticipant: async () => ({ meetingId: 'm', agentSlug: 'a', sessionId: 's', userId: 'member' }),
}))
vi.mock('@shared/lib/agent-actor/agent-catalog', () => ({
  agents: { resolveRecord: async () => ({ slug: 'a', files, locks }) },
  resolveAgentRecordWithRole: async () => ({ agent: { slug: 'a', files, locks }, role }),
}))

const app = new Hono().route('/api/agents', agents)
const url = (name: string) => '/api/agents/display-a/files/' + name
const put = (name: string, tag?: string, body = 'updated') => app.request(url(name), {
  method: 'PUT', headers: tag ? { 'If-Match': tag } : {}, body,
})

beforeEach(async () => {
  role = 'user'
  guest = false
  root = await mkdtemp(join(tmpdir(), 'files-write-'))
  await mkdir(root + '/.claude')
  for (const name of ['test.md', 'other.markdown', 'AGENTS.md', 'CLAUDE.md', '.claude/x.md', '.env']) {
    await writeFile(root + '/' + name, ['AGENTS.md', 'CLAUDE.md'].includes(name) ? 'instructions' : 'old')
  }
  await writeFile(root + '/AGENTS.MD', 'instructions')
  await symlink('AGENTS.md', root + '/alias.md')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true })
})

it.each(['test.md', 'other.markdown'])('serializes writes against the GET version of %s', async name => {
  const read = await app.request(url(name))
  expect(await read.text()).toBe('old')
  expect(read.headers.get('X-File-Editable')).toBe('1')
  const tag = read.headers.get('etag')!
  const answers = await Promise.all([put(name, tag), put(name, tag)])
  expect(answers.map(r => r.status).sort()).toEqual([200, 412])
  const latest = await app.request(url(name))
  expect(await latest.text()).toBe('updated')
  expect(latest.headers.get('etag')).not.toBe(tag)
  for (const answer of answers) expect(answer.headers.get('etag')).toBe(latest.headers.get('etag'))
})

it('refuses a viewer and omits the edit flag', async () => {
  role = 'viewer'
  const read = await app.request(url('test.md'))
  expect(read.headers.has('X-File-Editable')).toBe(false)
  expect((await put('test.md', read.headers.get('etag')!)).status).toBe(403)
})

it('lets a meeting guest read without the edit flag', async () => {
  guest = true
  const read = await app.request(url('test.md'))
  expect(read.status).toBe(200)
  expect(read.headers.has('X-File-Editable')).toBe(false)
  expect((await put('test.md', read.headers.get('etag')!)).status).toBe(403)
})

it('refuses managed paths, aliases and non-Markdown files before comparing versions', async () => {
  for (const name of ['AGENTS.md', 'CLAUDE.md', '.claude/x.md', '.env', 'alias.md', 'AGENTS.MD']) {
    expect((await put(name, '"any"')).status, name).toBe(403)
    expect(await readFile(root + '/' + name, 'utf8')).not.toBe('updated')
  }
})

it('requires an existing file, a precondition and a bounded body', async () => {
  expect((await put('test.md')).status).toBe(428)
  expect((await put('missing.md', '"old"')).status).toBe(404)
  expect((await put('test.md', '"old"', 'x'.repeat(5_000_001))).status).toBe(413)
})

it('reports the competing version if the stored bytes differ', async () => {
  const read = await app.request(url('test.md'))
  vi.spyOn(files, 'putDoc').mockImplementationOnce(async () => writeFile(root + '/test.md', 'another'))
  const answer = await put('test.md', read.headers.get('etag')!)
  expect(answer.status).toBe(412)
  expect(answer.headers.get('etag')).toBe((await app.request(url('test.md'))).headers.get('etag'))
})

it('returns a version that an agent write during verification makes stale', async () => {
  const tag = (await app.request(url('test.md'))).headers.get('etag')!
  const getDoc = files.getDoc.bind(files)
  vi.spyOn(files, 'getDoc').mockImplementationOnce(async path => {
    const bytes = await getDoc(path)
    await writeFile(root + '/test.md', 'agent wrote this')
    return bytes
  })
  const saved = await put('test.md', tag)
  expect((await put('test.md', saved.headers.get('etag')!, 'next')).status).toBe(412)
  expect(await readFile(root + '/test.md', 'utf8')).toBe('agent wrote this')
})

it('refuses the file an instructions link leads to', async () => {
  await rm(root + '/CLAUDE.md')
  await symlink('test.md', root + '/CLAUDE.md')
  const read = await app.request(url('test.md'))
  expect(read.headers.has('X-File-Editable')).toBe(false)
  expect((await put('test.md', read.headers.get('etag')!)).status).toBe(403)
})

it('refuses linked instructions in a store that does not resolve links', async () => {
  vi.spyOn(files, 'resolve').mockImplementation(async path => path)
  await rm(root + '/CLAUDE.md')
  await symlink('test.md', root + '/CLAUDE.md')
  const read = await app.request(url('test.md'))
  expect(read.headers.has('X-File-Editable')).toBe(false)
  expect((await put('test.md', read.headers.get('etag')!)).status).toBe(403)
  expect((await put('alias.md', '"any"')).status).toBe(403)
})

it('refuses a file without write permission', async () => {
  await chmod(root + '/test.md', 0o444)
  const read = await app.request(url('test.md'))
  expect(read.headers.has('X-File-Editable')).toBe(false)
  expect((await put('test.md', read.headers.get('etag')!)).status).toBe(403)
  expect(await readFile(root + '/test.md', 'utf8')).toBe('old')
})

it('accepts one of two writes that reach different server instances', async () => {
  const tag = (await app.request(url('test.md'))).headers.get('etag')!
  vi.resetModules()
  const other = new Hono().route('/api/agents', (await import('./agents')).default)
  const putDoc = files.putDoc.bind(files)
  let wait = 0
  vi.spyOn(files, 'putDoc').mockImplementation(async (path, bytes) => {
    await new Promise(resolve => setTimeout(resolve, wait += 100))
    await putDoc(path, bytes)
  })
  const answers = await Promise.all([app, other].map((server, i) => server.request(url('test.md'), {
    method: 'PUT', headers: { 'If-Match': tag }, body: `writer ${i}`,
  })))
  expect(answers.map(answer => answer.status).sort()).toEqual([200, 412])
})
