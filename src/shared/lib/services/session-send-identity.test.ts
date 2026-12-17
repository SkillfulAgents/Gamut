import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { JsonlMessageEntry } from '@shared/lib/types/agent'
import { restoreSessionSend, tagSessionSend } from './session-send-identity'

function user(content: JsonlMessageEntry['message']['content']): JsonlMessageEntry {
  return {
    type: 'user', sessionId: 'main', uuid: randomUUID(), parentUuid: null,
    timestamp: new Date().toISOString(), message: { role: 'user', content },
  }
}

it('leaves ordinary messages and malformed markers untouched', () => {
  for (const text of ['hello', 'a ' + tagSessionSend(randomUUID(), 'quoted'), '<!-- gamut-send invalid -->\nbody']) {
    const row = user(text)
    expect(restoreSessionSend(row)).toBe(row)
  }
})

it('preserves a literal marker pasted into a main-session message', () => {
  const pasted = tagSessionSend(randomUUID(), 'quoted')
  const row = user(pasted)
  row.message.content = tagSessionSend(row.uuid, pasted, false)
  expect(restoreSessionSend(row)).toMatchObject({ uuid: row.uuid, message: { content: pasted } })
})

it('restores the host ID of a queued human send exactly once, retaining subsequent blocks and ignoring user-entered tags', () => {
  const id = randomUUID()
  const text = tagSessionSend(randomUUID(), 'user content')
  const row = {
    ...user([
      { type: 'text', text: tagSessionSend(id, text) },
      { type: 'text', text: 'another block' },
    ]),
    isQueuedCommand: true,
  }
  expect(restoreSessionSend(row)).toMatchObject({
    uuid: id,
    message: {
      content: [
        { type: 'text', text },
        { type: 'text', text: 'another block' },
      ],
    },
  })
  expect(restoreSessionSend({ ...row, isQueuedCommand: false }).uuid).toBe(row.uuid)
})
