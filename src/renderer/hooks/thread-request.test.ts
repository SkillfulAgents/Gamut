// @vitest-environment jsdom
import { File } from 'node:buffer'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { forgetDiscussion, newDiscussionId, threadRequest } from './thread-request'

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
  const send = (path: string, bytes = 'original') => threadRequest('discussion', 'question ' + path, undefined, {
    body: 'question',
    attachments: [{ type: 'file', id: crypto.randomUUID(), file: file(bytes) as unknown as globalThis.File }],
  })
  const original = await send('/old')
  sessionStorage.clear()
  expect(original.recoverUpload).toBeUndefined()
  const recovery = await send('/new')
  expect(recovery.requestId).toBe(original.requestId)
  expect(recovery.recoverUpload).toBe(true)
  expect((await send('/new', 'edited')).requestId).not.toBe(original.requestId)
  expect(JSON.stringify(localStorage)).not.toMatch(/private|old|question|original/)
  recovery.accepted()
  expect((await send('/new')).requestId).not.toBe(original.requestId)
})
