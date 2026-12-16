import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createInMemorySessionStore } from '@shared/lib/agent-actor/testing/in-memory-session-store'
import { transcriptPath } from '@shared/lib/agent-actor/session-store'
import { sideChatPrompt } from './side-chat-context'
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
