// @libsql-must-pass
import { describe, expect, it, vi } from 'vitest'
import { getSessionMessagesDelta, getSessionMessagesPage } from '@shared/lib/services/session-service'
import { READ_CHUNK_MIN } from '../jsonl-files'
import { transcriptPath } from '../session-store'
import { createInMemorySessionStore } from '../testing/in-memory-session-store'
import { PendingSends } from './pending-sends'

function user(uuid: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'user', uuid, sessionId: 's', timestamp: new Date(0).toISOString(), parentUuid: null,
    message: { role: 'user', content: 'same text' }, ...extra,
  }) + '\n'
}

function attachment(uuid: string) {
  return JSON.stringify({
    type: 'attachment', uuid: 'unrelated-' + uuid, sessionId: 's', timestamp: new Date(0).toISOString(),
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'same text', source_uuid: uuid },
  }) + '\n'
}

function session() {
  const store = createInMemorySessionStore('agent')
  const path = transcriptPath(store, 's')
  const sends = new PendingSends(store, 's')
  const add = (uuid: string) => sends.add(uuid, { content: 'same text', sender: { id: uuid, name: 'Alice' } }, true)
  const append = (text: string) => store.files.append(path, text)
  const page = (limit = 300) => sends.withMessages(() => getSessionMessagesPage(store, 's', { limit }))
  const delta = (after: string) => sends.withMessages(() => getSessionMessagesDelta(store, 's', { after }))
  const pending = async () => (await sends.withMessages(async () => ({ messages: [] }))).pendingMessages!
  const watchNextRead = async () => {
    const file = await store.files.open(path)
    vi.spyOn(store.files, 'open').mockResolvedValueOnce(file)
    return vi.spyOn(file, 'readAt')
  }
  return { store, path, sends, add, append, page, delta, pending, watchNextRead }
}

describe('live sends and the transcript read together', () => {
  it('returns the display text and author even while the transcript is absent', async () => {
    const { add, page } = session()
    add('u1')
    expect(await page()).toMatchObject({
      messages: [], nextCursor: null,
      pendingMessages: [{ content: 'same text', uuid: 'u1', sender: { id: 'u1', name: 'Alice' }, queued: true }],
    })
  })

  it('keeps a picked-up send visible until the attachment is readable', async () => {
    const { add, append, sends, page, pending } = session()
    add('first')
    add('second')
    sends.pickedUp('first')
    sends.pickedUp('first')
    sends.pickedUp('unknown')
    await sends.confirmWritten()
    expect((await page()).pendingMessages).toMatchObject([{ uuid: 'first', pickedUp: true }, { uuid: 'second' }])
    const line = attachment('first')
    await append(line.slice(0, 50))
    expect((await page()).pendingMessages).toHaveLength(2)
    await append(line.slice(50))
    expect(await page()).toMatchObject({ messages: [{ id: 'first' }], pendingMessages: [{ uuid: 'second' }] })
    sends.pickedUp('first')
    expect(await pending()).toMatchObject([{ uuid: 'second' }])
  })

  it('a delta with no new rows still knows the queue and then retires each merged send', async () => {
    const { add, append, delta, pending } = session()
    await append(user('before'))
    add('one')
    add('two')
    add('three')
    expect((await delta('before')).pendingMessages).toHaveLength(3)
    await append(user('two', { mergedSendUuids: ['one', 'unknown'] }))
    const result = await delta('before')
    expect(result.messages.map((m) => m.id)).toContain('two')
    expect(result.pendingMessages).toMatchObject([{ uuid: 'three' }])
    expect(await pending()).toMatchObject([{ uuid: 'three' }])
  })

  it('never infers delivery from identical text, a command start, a result, or a full page', async () => {
    const { add, append, sends, page } = session()
    add('u')
    sends.pickedUp('u')
    await append(Array.from({ length: 410 }, (_, i) => user('unrelated-' + i)).join(''))
    await sends.confirmWritten()
    const response = await page()
    expect(response.nextCursor).toBeTruthy()
    expect(response.pendingMessages).toMatchObject([{ uuid: 'u', pickedUp: true }])
  })

  it.each([user('old'), attachment('old'), user('batch', { mergedSendUuids: ['old'] })])(
    'finds an unseen receipt above the page, without pickup or result frames (%#)', async (line) => {
      const { add, append, page, pending } = session()
      const history = user('unrelated') + user('not-this-one')
      await append(history)
      add('old')
      add('still-queued')
      await append(line + Array.from({ length: 430 }, (_, i) => user('new-' + i)).join(''))
      const response = await page()
      expect(response.messages).toHaveLength(300)
      expect(response.messages.map((m) => m.id)).not.toContain('old')
      expect(response.pendingMessages).toMatchObject([{ uuid: 'still-queued' }])
      expect(await pending()).toMatchObject([{ uuid: 'still-queued' }])
    },
  )

  it('only rechecks new off-page bytes and never skips a partially written last line', async () => {
    const { sends, add, append, page, store, pending } = session()
    add('u')
    await append(Array.from({ length: 12 }, (_, i) => user('unrelated-' + i)).join(''))
    const open = vi.spyOn(store.files, 'open')
    const first = await page(3)
    expect(first.nextCursor).toBeTruthy()
    const reads = open.mock.calls.length
    open.mockClear()
    expect((await page(3)).pendingMessages).toHaveLength(1)
    expect(open.mock.calls.length).toBe(reads - 1)
    const tail = user('u')
    await append(tail.slice(0, -10))
    await sends.confirmWritten()
    expect(await pending()).toHaveLength(1)
    await append(tail.slice(-10))
    await sends.confirmWritten()
    expect(await pending()).toHaveLength(0)
  })

  it('finds a recent receipt in one tail read with no viewer, even on a cold session', async () => {
    const { add, append, pending, sends, watchNextRead } = session()
    await append(user('old', { padding: 'x'.repeat(8 * READ_CHUNK_MIN) }))
    add('new')
    add('discarded')
    sends.discard('discarded')
    await append(attachment('new') + user('later'))
    const read = await watchNextRead()
    await sends.confirmWritten()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0]![0]).toBeGreaterThan(0)
    expect(await pending()).toMatchObject([{ uuid: 'discarded', discarded: true }])
  })

  it('reuses the previous page boundary to stop before the old history while queued', async () => {
    const { add, append, page, pending, sends, watchNextRead, store } = session()
    await append(user('old', { padding: 'x'.repeat(8 * READ_CHUNK_MIN) }) + user('one') + user('two') + user('three'))
    const open = vi.spyOn(store.files, 'open')
    expect((await page(2)).nextCursor).toBeTruthy()
    const normalPageOpens = open.mock.calls.length
    add('queued')
    open.mockClear()
    expect((await page(2)).pendingMessages).toHaveLength(1)
    expect(open).toHaveBeenCalledTimes(normalPageOpens)
    const read = await watchNextRead()
    await sends.confirmWritten()
    expect(read).toHaveBeenCalledTimes(1)
    expect(await pending()).toMatchObject([{ uuid: 'queued' }])
  })

  it('does not advance past a send both added and pushed above the page during a read', async () => {
    const { add, append, page, store, sends } = session()
    await append(user('before'))
    const first = await sends.withMessages(async () => {
      add('late')
      await append(attachment('late') + user('one') + user('two') + user('three'))
      return getSessionMessagesPage(store, 's', { limit: 2 })
    })
    expect(first.nextCursor).toBeTruthy()
    expect(first.pendingMessages).toEqual([])
    expect(sends.get('late')).toBeDefined()
    expect((await page(2)).pendingMessages).toEqual([])
    expect(sends.get('late')).toBeUndefined()
  })

  it.each([false, true])('validates the earlier row ID after a rewrite at the same byte offset (longer=%s)', async (longer) => {
    const { add, append, page, store, path } = session()
    await append(user('old1') + user('old2') + user('old3') + user('old4'))
    expect((await page(2)).nextCursor).toMatch(/^old3:/)
    add('mine')
    const rewritten = user('mine') + user('new2') + user('new3') + user('new4') + (longer ? user('new5') : '')
    await store.files.write(path, Buffer.from(rewritten))
    const refreshed = await page(2)
    expect(refreshed.messages.map((row) => row.id)).not.toContain('mine')
    expect(refreshed.pendingMessages).toEqual([])
  })

  it('skips malformed rows and ignores meta rows with a matching ID', async () => {
    const { add, append, sends, pending } = session()
    add('missing')
    await append(attachment('missing').slice(0, -10) + '\n"stray text"\nnull\n' + user('missing', { isMeta: true }))
    await sends.confirmWritten()
    expect(await pending()).toMatchObject([{ uuid: 'missing' }])
  })

  it('the read that lost the race to another reader still has a copy', async () => {
    const { add, sends, append, page, pending } = session()
    add('u')
    const slow = Promise.withResolvers<{ messages: []; nextCursor: null }>()
    const before = sends.withMessages(() => slow.promise)
    await append(attachment('u'))
    expect(await page()).toMatchObject({ messages: [{ id: 'u' }], pendingMessages: [] })
    slow.resolve({ messages: [], nextCursor: null })
    expect(await before).toMatchObject({ messages: [], pendingMessages: [{ uuid: 'u' }] })
    expect(await pending()).toEqual([])
  })

  it('does not look past an earlier page when an append races its off-page check', async () => {
    const { store, sends, add, append, page } = session()
    add('u')
    await append(user('one') + user('two') + user('three') + user('four'))
    const response = await sends.withMessages(async () => {
      const earlier = await getSessionMessagesPage(store, 's', { limit: 2 })
      await append(user('u'))
      await sends.confirmWritten()
      return earlier
    })
    expect(response.nextCursor).toBeTruthy()
    expect(response.pendingMessages).toMatchObject([{ uuid: 'u' }])
    expect(await page()).toMatchObject({ pendingMessages: [] })
  })

  it('a fresh send arriving mid-read first appears on the next read', async () => {
    const { add, sends, page } = session()
    const first = await sends.withMessages(async () => {
      add('later')
      return { messages: [] }
    })
    expect(first.pendingMessages).toEqual([])
    expect((await page()).pendingMessages).toMatchObject([{ uuid: 'later' }])
  })

  it('a read that fails or aborts leaves every unseen send intact', async () => {
    const { sends, add, pending } = session()
    add('u')
    const controller = new AbortController()
    controller.abort()
    await expect(sends.withMessages(async () => ({ messages: [], nextCursor: 'row:500' }), controller.signal)).rejects.toThrow()
    await expect(sends.withMessages(async () => { throw new Error('network filesystem') })).rejects.toThrow('network filesystem')
    expect(await pending()).toMatchObject([{ uuid: 'u' }])
  })

  it('does not retain receipt history or reread a settled transcript between turns', async () => {
    const { store, sends, add, append, pending } = session()
    const ids = Array.from({ length: 601 }, (_, i) => String(i))
    for (const uuid of ids) add(uuid)
    await append(ids.map((uuid) => attachment(uuid)).join(''))
    await sends.confirmWritten()
    const stat = vi.spyOn(store.files, 'stat')
    const open = vi.spyOn(store.files, 'open')
    for (const uuid of ids) sends.pickedUp(uuid)
    await sends.confirmWritten()
    expect(await pending()).toEqual([])
    expect(stat).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
})
