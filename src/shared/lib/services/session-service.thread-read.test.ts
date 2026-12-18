/**
 * What a thread's message reads show.
 *
 * A thread is a fork of its parent session, so its transcript opens with the
 * parent's rows, each stamped `forkedFrom`. The thread shows only what was
 * said in it, and its paging ends at the first copied row without walking
 * the copied history. An ordinary forked session is read as before: it shows
 * what it copied.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

import { getSessionMessagesDelta, getSessionMessagesPage } from './session-service'
import { createLocalSessionStore } from '@shared/lib/agent-actor/local-session-store'
import { workspaceFilesGoByPath } from '@shared/lib/workspace-confinement/testing'

// This file watches Node's `fs`, which the native workspace calls do not go through.
workspaceFilesGoByPath()

const AGENT = 'thread-read-agent'
const PARENT = 'parent-session'

let testDir: string
let originalDataDir: string | undefined

beforeAll(async () => {
  testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'thread-read-'))
  originalDataDir = process.env.SUPERAGENT_DATA_DIR
  process.env.SUPERAGENT_DATA_DIR = testDir
})

afterAll(async () => {
  if (originalDataDir) process.env.SUPERAGENT_DATA_DIR = originalDataDir
  else delete process.env.SUPERAGENT_DATA_DIR
  await fs.promises.rm(testDir, { recursive: true, force: true })
})

let second = 0
const at = () => new Date(Date.UTC(2026, 0, 3, 0, 0, second++)).toISOString()

/** `turns` question-and-answer pairs. With `copied`, every row carries the fork's stamp. */
function turns(prefix: string, sessionId: string, count: number, opts: { copied?: boolean; padding?: number } = {}): object[] {
  const stamp = (uuid: string) => (opts.copied ? { forkedFrom: { sessionId: PARENT, messageUuid: `src-${uuid}` } } : {})
  const pad = 'x'.repeat(opts.padding ?? 0)
  return Array.from({ length: count }, (_, i) => [
    { type: 'user', uuid: `${prefix}-u-${i}`, timestamp: at(), sessionId, parentUuid: null, message: { role: 'user', content: `${prefix} question ${i} ${pad}` }, ...stamp(`u-${i}`) },
    { type: 'assistant', uuid: `${prefix}-a-${i}`, timestamp: at(), sessionId, parentUuid: null, message: { id: `${prefix}-msg-${i}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `${prefix} answer ${i}` }] }, ...stamp(`a-${i}`) },
  ]).flat()
}

/** The bookkeeping the SDK writes after the last copied row of a fork. */
const forkTail = (sessionId: string) => [{ type: 'custom-title', sessionId, customTitle: 'Parent' }]

async function writeTranscript(sessionId: string, rows: object[]): Promise<number> {
  const dir = path.join(testDir, 'agents', AGENT, 'workspace', '.claude', 'projects', '-workspace')
  await fs.promises.mkdir(dir, { recursive: true })
  const content = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  await fs.promises.writeFile(path.join(dir, `${sessionId}.jsonl`), content)
  return Buffer.byteLength(content)
}

const ids = (page: { messages: { id: string }[] }) => page.messages.map((message) => message.id)

/** Bytes read off disk until `stop()`: every reader bottoms out in a file handle's `read` (see the page-cost suite). */
function countBytesRead(): { bytes: number; stop: () => void } {
  const account = { bytes: 0, stop: () => vi.restoreAllMocks() }
  const realOpen = fs.promises.open.bind(fs.promises)
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...(args as Parameters<typeof realOpen>))
    const realRead = handle.read.bind(handle)
    handle.read = (async (...readArgs: unknown[]) => {
      const result = await realRead(...(readArgs as Parameters<typeof realRead>))
      account.bytes += result.bytesRead
      return result
    }) as typeof handle.read
    return handle
  })
  return account
}

async function walk(sessionId: string, limit: number, thread: boolean): Promise<string[][]> {
  const store = createLocalSessionStore(AGENT)
  const pages: string[][] = []
  let page = await getSessionMessagesPage(store, sessionId, { limit, thread })
  pages.push(ids(page))
  for (let i = 0; i < 50 && page.nextCursor; i++) {
    page = await getSessionMessagesPage(store, sessionId, { limit, cursor: page.nextCursor, thread })
    pages.push(ids(page))
  }
  expect(page.nextCursor).toBeNull()
  return pages
}

describe('message reads of a thread', () => {
  it('pages only what was said in the thread, and ends at the first copied row', async () => {
    await writeTranscript('thread-1', [...turns('old', 'thread-1', 30, { copied: true }), ...forkTail('thread-1'), ...turns('own', 'thread-1', 3)])
    const own = ['own-u-0', 'own-a-0', 'own-u-1', 'own-a-1', 'own-u-2', 'own-a-2']

    const whole = await getSessionMessagesPage(createLocalSessionStore(AGENT), 'thread-1', { limit: 50, thread: true })
    expect(ids(whole)).toEqual(own)
    expect(whole.nextCursor).toBeNull()

    // Small pages reach the same rows, oldest page last, and report no older page after the first own row.
    const pages = await walk('thread-1', 2, true)
    expect(pages.reverse().flat()).toEqual(own)

    // A page that fills exactly at the first own row still says nothing is older.
    const exact = await getSessionMessagesPage(createLocalSessionStore(AGENT), 'thread-1', { limit: 6, thread: true })
    expect(ids(exact)).toEqual(own)
    expect(exact.nextCursor).toBeNull()
  })

  it('is empty, with no older page, before the first reply is written', async () => {
    await writeTranscript('thread-new', [...turns('old', 'thread-new', 5, { copied: true }), ...forkTail('thread-new')])
    const page = await getSessionMessagesPage(createLocalSessionStore(AGENT), 'thread-new', { limit: 20, thread: true })
    expect(page).toEqual({ messages: [], nextCursor: null })
  })

  it('does not read the copied history to serve a page', async () => {
    // About 2 MB copied from the parent, then one short exchange.
    const size = await writeTranscript('thread-big', [
      ...turns('old', 'thread-big', 400, { copied: true, padding: 5000 }),
      ...forkTail('thread-big'),
      ...turns('own', 'thread-big', 1),
    ])
    expect(size).toBeGreaterThan(2_000_000)

    const read = countBytesRead()
    const page = await getSessionMessagesPage(createLocalSessionStore(AGENT), 'thread-big', { limit: 100, thread: true }).finally(read.stop)
    expect(ids(page)).toEqual(['own-u-0', 'own-a-0'])
    expect(page.nextCursor).toBeNull()
    expect(read.bytes).toBeGreaterThan(0)
    // The tail chunks that hold the own rows and the newest copied row, never the megabytes below.
    expect(read.bytes).toBeLessThan(200_000)
  })

  it('answers a delta from the thread’s own rows, and resyncs on an anchor that is a copied row', async () => {
    await writeTranscript('thread-delta', [...turns('old', 'thread-delta', 4, { copied: true }), ...forkTail('thread-delta'), ...turns('own', 'thread-delta', 3)])
    const store = createLocalSessionStore(AGENT)

    const delta = await getSessionMessagesDelta(store, 'thread-delta', { after: 'own-u-1', thread: true })
    expect(delta.resync).toBeUndefined()
    expect(ids(delta)).toEqual(['own-u-1', 'own-a-1', 'own-u-2', 'own-a-2'])

    const first = await getSessionMessagesDelta(store, 'thread-delta', { after: 'own-u-0', thread: true })
    expect(ids(first)[0]).toBe('own-u-0')

    expect(await getSessionMessagesDelta(store, 'thread-delta', { after: 'old-a-3', thread: true })).toMatchObject({ messages: [], resync: true })
  })

  it('still shows an ordinary forked session its copied history', async () => {
    await writeTranscript('plain-fork', [...turns('old', 'plain-fork', 3, { copied: true }), ...forkTail('plain-fork'), ...turns('own', 'plain-fork', 1)])
    const store = createLocalSessionStore(AGENT)

    const page = await getSessionMessagesPage(store, 'plain-fork', { limit: 50 })
    expect(ids(page)).toEqual(['old-u-0', 'old-a-0', 'old-u-1', 'old-a-1', 'old-u-2', 'old-a-2', 'own-u-0', 'own-a-0'])
    expect((await walk('plain-fork', 3, false)).reverse().flat()).toEqual(ids(page))

    const delta = await getSessionMessagesDelta(store, 'plain-fork', { after: 'old-a-2' })
    expect(ids(delta)).toEqual(['old-a-2', 'own-u-0', 'own-a-0'])
  })
})
