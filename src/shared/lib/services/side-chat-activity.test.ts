import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createInMemorySessionStore } from '@shared/lib/agent-actor/testing/in-memory-session-store'
import { transcriptPath } from '@shared/lib/agent-actor/session-store'
import { threadMentionSuffix } from '../utils/side-chat-reference'
import { readCount, sideChatActivity } from './side-chat-activity'
import { sideChatPrompt, tagSideChatSend } from './side-chat-context'
import { parseUserSends } from '../utils/user-message-parts'
import { readChildPage, refreshSideChatActivity, recordSideChatRead } from '@shared/lib/agent-actor/side-chat-activity'
import { exportSessionMetadata } from './session-metadata-file'
import { sessionMetadataSchema } from './session-metadata-schema'

function turn(type: 'assistant' | 'user', content: string) {
  return {
    type,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    parentUuid: null,
    sessionId: 'child',
    message: { role: type, content },
  }
}

async function fixture() {
  const store = createInMemorySessionStore('scout')
  const parent = turn('assistant', 'Private parent')
  const context = { anchorMessageUuid: parent.uuid, anchor: 'Private parent', recent: '', afterBoundary: '' }
  const first = turn('user', sideChatPrompt(context, 'parent', 'Question', true))
  const receipt = { userId: 'alice', requestId: randomUUID(), initialMessageUuid: first.uuid }
  const meta = {
    name: 'Topic',
    sideChat: { anchorMessageUuid: parent.uuid, parentSessionId: 'parent', pending: false },
    creationSetup: receipt,
  }
  await store.index.update('child', () => meta)
  const last = turn('assistant', 'Latest   answer\n' + 'x'.repeat(300))
  const transcript = [
    parent,
    first,
    ...Array.from({ length: 51 }, () => turn('assistant', 'A')),
    last,
    { ...turn('assistant', 'hidden'), isMeta: true },
    { ...turn('assistant', 'fork'), forkedFrom: { sessionId: 'parent', messageUuid: parent.uuid } },
  ]
  const write = (rows: typeof transcript) =>
    store.files.putDoc(transcriptPath(store, 'child'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  await write(transcript)
  return { store, first, last, transcript, write, metadata: async () => (await store.index.get('child'))?.meta }
}

it('projects only visible child messages beyond one page, with bounded preview and no duplicate counts on replay', async () => {
  const { store, last, metadata, write, transcript } = await fixture()
  await refreshSideChatActivity(store, 'child')
  const first = await metadata()
  expect(first?.sideChatActivity).toMatchObject({
    replyCount: 53,
    lastMessageUuid: last.uuid,
    lastActivity: last.timestamp,
  })
  expect(first?.sideChatActivity?.preview).toBe('Latest answer ' + 'x'.repeat(186))
  expect(sessionMetadataSchema.parse(first)).toEqual(first)
  await refreshSideChatActivity(store, 'child')
  expect(await metadata()).toEqual(first)
  await write(transcript.slice(0, 10))
  await refreshSideChatActivity(store, 'child')
  expect(await metadata()).toEqual(first)
})

it('records only an exact latest cursor for the right parent without clobbering another reader or exporting receipts', async () => {
  const { store, first, last, metadata } = await fixture()
  await refreshSideChatActivity(store, 'child')
  const mark = (user: string, uuid = last.uuid, parent = 'parent') =>
    recordSideChatRead(store, 'child', parent, user, uuid)
  expect(await mark('alice', first.uuid)).toBe(false)
  expect(await mark('alice', last.uuid, 'wrong')).toBe(false)
  expect((await metadata())?.sideChatReadCounts).toBeUndefined()
  expect(await Promise.all([mark('alice'), mark('bob'), mark('alice')])).toEqual([true, true, true])
  expect((await metadata())?.sideChatReadCounts).toEqual({ alice: 53, bob: 53 })
  expect((await exportSessionMetadata(store)).metadata.child).not.toHaveProperty('sideChatReadCounts')
  await store.index.delete(['child'])
  expect(await mark('alice')).toBe(false)
  expect(await metadata()).toBeUndefined()
})

it('never reads a missing or unrelated transcript for a stale terminal event', async () => {
  const { store } = await fixture()
  const opened = vi.spyOn(store.files, 'open')
  await store.index.update('parent', () => ({ name: 'Parent' }))
  for (const id of ['missing', 'parent']) await refreshSideChatActivity(store, id)
  expect(opened).not.toHaveBeenCalled()
})

it('only reads a small tail for a short new turn after a large inherited prefix', async () => {
  const { store, metadata, write, transcript } = await fixture()
  await write([turn('assistant', 'p'.repeat(2 * 1024 * 1024)), ...transcript])
  await refreshSideChatActivity(store, 'child')
  const appended = turn('assistant', 'Fresh')
  await store.files.append(transcriptPath(store, 'child'), JSON.stringify(appended) + '\n')
  const open = store.files.open.bind(store.files)
  const offsets: number[] = []
  vi.spyOn(store.files, 'open').mockImplementation(async (path) => {
    const file = await open(path)
    const read = file.readAt.bind(file)
    file.readAt = (offset, length, signal) => {
      offsets.push(offset)
      return read(offset, length, signal)
    }
    return file
  })
  await refreshSideChatActivity(store, 'child')
  expect(offsets).toHaveLength(1)
  offsets.length = 0
  const page = await readChildPage(store, 'child', transcript[1].uuid)
  expect(page.at(-1)?.text).toBe('Fresh')
  expect(page).toHaveLength(50)
  expect(offsets).toHaveLength(1)
  expect(offsets[0]).toBeGreaterThan(1024 * 1024)
  expect((await metadata())?.sideChatActivity).toMatchObject({
    replyCount: 54,
    lastMessageUuid: appended.uuid,
    preview: 'Fresh',
  })
})

it('counts and reads an attachment-only opening, even after reload and a later answer', async () => {
  const { appendAttachedFiles } = await import('@shared/lib/utils/attached-files')
  const { store, first, last, metadata, write, transcript } = await fixture()
  const files = appendAttachedFiles('', ['uploads/report.pdf'])
  first.message.content = first.message.content.replace('Question', files)
  await write([transcript[0], first])
  await refreshSideChatActivity(store, 'child')
  expect((await metadata())?.sideChatActivity).toMatchObject({ replyCount: 1, lastMessageUuid: first.uuid, preview: expect.stringContaining('report.pdf') })
  await write([transcript[0], first, last])
  await refreshSideChatActivity(store, 'child')
  expect((await metadata())?.sideChatActivity).toMatchObject({ replyCount: 2, lastMessageUuid: last.uuid })
  expect(await recordSideChatRead(store, 'child', 'parent', 'bob', last.uuid)).toBe(true)
  const turns = await readChildPage(store, 'child', first.uuid, undefined, last.uuid)
  expect(turns.map(t => t.text)).toEqual([files, last.message.content])
})

it('pages and polls only a verified child suffix, revalidating the hint after a rewrite', async () => {
  const { childTranscriptReader } = await import('@shared/lib/agent-actor/side-chat-activity')
  const { getTranscriptMessagesPage, getTranscriptMessagesDelta } = await import('./session-service')
  const { store, first, last, write, transcript } = await fixture()
  const inherited = turn('assistant', 'p'.repeat(2 * 1024 * 1024))
  const rows = [inherited, first, ...Array.from({ length: 2500 }, () => turn('assistant', 'child'.repeat(100))), last]
  await write(rows)
  const resolve = childTranscriptReader(store)
  const file = await resolve('child', first.uuid)
  expect(file).toBeDefined()
  const open = store.files.open.bind(store.files)
  let bytes = 0
  vi.spyOn(store.files, 'open').mockImplementation(async path => {
    const file = await open(path)
    const read = file.readAt.bind(file)
    file.readAt = (pos, len, signal) => {
      bytes += len
      return read(pos, len, signal)
    }
    return file
  })
  const verified = (await resolve('child', first.uuid))!.child!
  const turns = await readChildPage(store, 'child', first.uuid, undefined, undefined, true, verified.offset)
  expect(turns.map(row => row.uuid)).toEqual(rows.slice(-50).map(row => row.uuid))
  expect(bytes).toBeLessThan(512 * 1024)
  bytes = 0
  const newest = await getTranscriptMessagesPage(store, (await resolve('child', first.uuid))!, { limit: 2 })
  expect(newest.messages.map(m => m.id)).toEqual(rows.slice(-2).map(t => t.uuid))
  const older = await getTranscriptMessagesPage(store, file!, { limit: 2, cursor: newest.nextCursor! })
  expect(older.messages.map(m => m.id)).toEqual(rows.slice(-4, -2).map(t => t.uuid))
  const appended = turn('assistant', 'delta')
  await store.files.append(transcriptPath(store, 'child'), JSON.stringify(appended) + '\n')
  const delta = await getTranscriptMessagesDelta(store, (await resolve('child', first.uuid))!, { after: last.uuid })
  expect(delta.messages.at(-1)?.id).toBe(appended.uuid)
  expect(bytes).toBeLessThan(1024 * 1024)
  await write(transcript)
  const moved = (await resolve('child', first.uuid))!
  const page = await getTranscriptMessagesPage(store, moved, { limit: 100 })
  expect(page.messages).toHaveLength(53)
  expect(page.messages[0]).toMatchObject({ id: first.uuid, content: { text: 'Question' } })
  expect(page.nextCursor).toBeNull()
  expect((await getTranscriptMessagesPage(store, moved, { limit: 10, cursor: transcript[0].uuid })).messages).toEqual([])
  expect(await getTranscriptMessagesDelta(store, moved, { after: transcript[0].uuid })).toMatchObject({ resync: true, messages: [] })
  await write([transcript[0], last])
  expect(await resolve('child', first.uuid)).toBeUndefined()
  await expect(resolve('child', first.uuid, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})

it('counts only agent replies when the discussion already contains the tagged requests', async () => {
  const { store, first, last, metadata, write, transcript } = await fixture()
  const discussionId = randomUUID()
  const meta = (await metadata())!
  await store.index.update('child', () => ({
    ...meta,
    sideChat: { ...meta.sideChat!, discussionId },
    sideChatActivity: sideChatActivity(0, first.uuid, first.timestamp, ''),
  }))
  const followUp = turn('user', '@Scout follow up')
  for (const row of [first, followUp]) {
    row.message.content += threadMentionSuffix({ messageUuid: row.uuid, discussionId, replyId: randomUUID(), excerpt: '' })
  }
  await write([transcript[0], first, turn('assistant', 'Answer'), followUp, turn('user', 'merged delivery'), last])
  await refreshSideChatActivity(store, 'child')
  const current = (await metadata())!
  expect(current.sideChatActivity?.replyCount).toBe(2)
  expect(readCount(current, 'alice')).toBe(0)
  await recordSideChatRead(store, 'child', 'parent', 'alice', last.uuid)
  expect(readCount((await metadata())!, 'alice')).toBe(2)
  expect(readCount((await metadata())!, 'bob')).toBe(0)
})

it('recognizes the first send when the SDK merges it under the next request ID', async () => {
  const { childTranscriptReader } = await import('@shared/lib/agent-actor/side-chat-activity')
  const { getTranscriptMessagesPage } = await import('./session-service')
  const { store, first, last, metadata, transcript } = await fixture()
  const discussionId = randomUUID()
  const meta = (await metadata())!
  await store.index.update('child', () => ({
    ...meta,
    sideChat: { ...meta.sideChat!, discussionId },
    sideChatActivity: sideChatActivity(0, first.uuid, first.timestamp, ''),
  }))
  const second = turn('user', 'Next question')
  const block = (row: typeof first) => ({
    type: 'text',
    text: row.message.content + threadMentionSuffix({ messageUuid: row.uuid, discussionId, replyId: randomUUID(), excerpt: '' }),
  })
  const merged = {
    ...second,
    mergedSendUuids: [first.uuid],
    message: { role: 'user', content: [block(first), block(second)] },
  }
  merged.message.content[0].text += '\n'
  merged.message.content[1].text = tagSideChatSend(second.uuid, merged.message.content[1].text)
  const write = () => store.files.putDoc(transcriptPath(store, 'child'),
    [transcript[0], merged, last].map(row => JSON.stringify(row)).join('\n') + '\n')
  await write()
  const resolve = childTranscriptReader(store)
  const file = await resolve('child', first.uuid)
  expect(file).toBeDefined()
  const page = await getTranscriptMessagesPage(store, file!, { limit: 50 })
  expect(page.messages.map(m => m.id)).toEqual([second.uuid, last.uuid])
  expect(JSON.stringify(page.messages)).not.toContain('Private parent')
  const opening = page.messages[0]
  if (opening.type !== 'user') throw new Error('Expected a merged user message')
  expect(parseUserSends(opening.content).map(s => s.text)).toEqual(['Question', 'Next question'])
  expect(opening.content.text).not.toContain('gamut-send')
  for (const id of [first.uuid, second.uuid]) {
    expect((await readChildPage(store, 'child', first.uuid, undefined, id)).at(-1)?.uuid).toBe(id)
  }
  await refreshSideChatActivity(store, 'child')
  expect((await metadata())?.sideChatActivity).toMatchObject({ replyCount: 1, lastMessageUuid: last.uuid })
  merged.message.content[1] = block(turn('user', 'Foreign request'))
  await write()
  expect(await resolve('child', first.uuid)).toBeUndefined()
  merged.message.content[1] = block(second)
  merged.message.content[0] = block(second)
  await write()
  expect(await resolve('child', first.uuid)).toBeUndefined()
})

it.each(['thinking', 'text'])('uses the drawer ID and one read position for an answer beginning with %s', async kind => {
  const { childTranscriptReader } = await import('@shared/lib/agent-actor/side-chat-activity')
  const { getTranscriptMessagesPage } = await import('./session-service')
  const { store, first, metadata } = await fixture()
  const meta = (await metadata())!
  await store.index.update('child', () => ({
    ...meta,
    sideChat: { ...meta.sideChat!, discussionId: randomUUID() },
    sideChatActivity: sideChatActivity(0, first.uuid, first.timestamp, ''),
  }))
  const id = randomUUID()
  const head = {
    ...turn('assistant', ''),
    message: { id, content: [kind === 'thinking' ? { type: 'thinking', thinking: 'private' } : { type: 'text', text: 'Part 1. ' }] },
  }
  const tail = {
    ...turn('assistant', ''),
    message: { id, content: [{ type: 'text', text: 'Part 2.' }] },
  }
  const write = (rows: unknown[]) => store.files.putDoc(transcriptPath(store, 'child'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  await write([first, head])
  await refreshSideChatActivity(store, 'child')
  await write([first, head, { ...turn('user', 'internal'), isMeta: true }, tail])
  const file = (await childTranscriptReader(store)('child', first.uuid))!
  const rich = await getTranscriptMessagesPage(store, file, { limit: 1 })
  const text = kind === 'thinking' ? 'Part 2.' : 'Part 1. Part 2.'
  expect(rich.messages).toMatchObject([{ id: head.uuid, content: { text } }])
  await refreshSideChatActivity(store, 'child')
  expect((await metadata())?.sideChatActivity).toMatchObject({
    lastMessageUuid: head.uuid, lastActivity: head.timestamp, replyCount: 1, preview: text,
  })
  expect(await recordSideChatRead(store, 'child', 'parent', 'alice', head.uuid)).toBe(true)
  expect(await recordSideChatRead(store, 'child', 'parent', 'bob', tail.uuid)).toBe(false)
  expect(await readChildPage(store, 'child', first.uuid, undefined, head.uuid, true)).toMatchObject([{ uuid: head.uuid, text }])

  // The oldest item on this page begins one block before the physical 50-row cutoff.
  const newer = Array.from({ length: 49 }, () => turn('assistant', 'Newer'))
  await store.files.append(transcriptPath(store, 'child'), newer.map(row => JSON.stringify(row)).join('\n') + '\n')
  const page = await readChildPage(store, 'child', first.uuid, undefined, undefined, true, file.child!.offset)
  expect(page).toHaveLength(50)
  expect(page[0]).toMatchObject({ uuid: head.uuid, text })
  expect(await readChildPage(store, 'child', first.uuid, head.uuid, undefined, true)).toEqual([])
  await refreshSideChatActivity(store, 'child')
  expect((await metadata())?.sideChatActivity?.replyCount).toBe(50)
})
