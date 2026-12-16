// @vitest-environment jsdom
import { File } from 'node:buffer'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { forgetDiscussion, newDiscussionId, threadRequest, threadRequestBody } from './thread-request'

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  vi.stubGlobal('crypto', webcrypto)
})
afterEach(() => vi.unstubAllGlobals())

it('keeps drafts separate and releases only the accepted sibling', () => {
  const key = ['alice', 'session', 'agent', 'message'] as const
  const id = newDiscussionId(...key)
  expect(newDiscussionId(...key)).toBe(id)
  expect(newDiscussionId('bob', 'session', 'agent', 'message')).not.toBe(id)
  forgetDiscussion(...key, id)
  const next = newDiscussionId(...key)
  expect(next).not.toBe(id)
  forgetDiscussion(...key, id)
  expect(newDiscussionId(...key)).toBe(next)
})

it('reuses the same reply ID across an ambiguous response and does not persist text', async () => {
  const first = await threadRequest('alice:sibling1', 'Sensitive question')
  expect(JSON.stringify(sessionStorage)).not.toContain('Sensitive question')
  expect((await threadRequest('alice:sibling1', 'Sensitive question')).requestId).toBe(first.requestId)
  expect((await threadRequest('alice:sibling2', 'Sensitive question')).requestId).not.toBe(first.requestId)
  expect((await threadRequest('alice:sibling1', 'An edit')).requestId).not.toBe(first.requestId)
  first.accepted()
  const next = await threadRequest('alice:sibling1', 'Sensitive question')
  expect(next.requestId).not.toBe(first.requestId)
  first.accepted()
  expect((await threadRequest('alice:sibling1', 'Sensitive question')).requestId).toBe(next.requestId)
})

it('recovers an ambiguous send after closing the tab without retaining the draft', async () => {
  localStorage.clear()
  const key = ['alice', 'session', 'agent', 'anchor'] as const
  const id = newDiscussionId(...key)
  const first = await threadRequest(id, 'Confidential message', key)
  sessionStorage.clear()
  expect(newDiscussionId(...key)).toBe(id)
  const retry = await threadRequest(id, 'Confidential message', key)
  expect(retry.requestId).toBe(first.requestId)
  expect(newDiscussionId(...key, [id])).not.toBe(id)
  expect(JSON.stringify(localStorage)).not.toContain('Confidential message')
  retry.accepted()
  forgetDiscussion(...key, id)
  sessionStorage.clear()
  expect(newDiscussionId(...key)).not.toBe(id)
  expect(localStorage.length).toBe(0)
})

it('recognizes a new upload of identical bytes after tab close, without retaining filenames or paths', async () => {
  const file = (text: string) => new File([text], 'private.txt')
  const send = (bytes = 'original') => threadRequest('discussion', 'question', undefined, {
    attachments: [{ type: 'file', id: crypto.randomUUID(), file: file(bytes) as unknown as globalThis.File }],
  })
  const original = await send()
  sessionStorage.clear()
  expect(original.recoverRequest).toBeUndefined()
  const recovery = await send()
  expect(recovery.requestId).toBe(original.requestId)
  expect(recovery.recoverRequest).toBe(true)
  expect((await send('edited')).requestId).not.toBe(original.requestId)
  expect(JSON.stringify(localStorage)).not.toMatch(/private|old|question|original/)
  recovery.accepted()
  expect((await send()).requestId).not.toBe(original.requestId)
})

it('recovers a pending file-only invitation when the prefill disappears, but respects a deliberate edit', async () => {
  const file = new File(['original'], 'report.txt') as unknown as globalThis.File
  const attachments = [{ type: 'file' as const, id: 'chip', file }]
  const upload = (body: string | null, recoverInvitation = false) =>
    threadRequest('sibling', body, undefined, { attachments, recoverInvitation })
  const first = await upload(null)
  sessionStorage.clear()
  const retry = await upload('', true)
  expect(retry).toMatchObject({ requestId: first.requestId, recoverRequest: true })
  expect(JSON.stringify(localStorage)).not.toMatch(/Scout|report.txt/)
  const edit = await upload('')
  expect(edit.requestId).not.toBe(first.requestId)
  expect((await upload('', true)).requestId).toBe(edit.requestId)
  retry.accepted()
  edit.accepted()
  expect((await upload('', true)).recoverRequest).toBeUndefined()
})

it.each(['', ' summarize'])('recovers a recipient renamed after sending a chip with prose "%s"', async (prose) => {
  const send = (name: string, slug = 'scout') =>
    threadRequest('discussion', threadRequestBody('[[agent:' + slug + '|' + name + ']]' + prose, 'scout'))
  const original = await send('Scout')
  expect(await send('Rover')).toMatchObject({ requestId: original.requestId, recoverRequest: true })
  expect((await send('Rover', 'other')).requestId).not.toBe(original.requestId)
})
