import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendUserEntry } from './transcript-append'

const SESSION = 'session-1'
const UUID = '11111111-2222-4333-8444-555555555555'

describe('appendUserEntry', () => {
  let dir: string
  let file: string
  const write = (entries: unknown[], end = '\n') => fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + end)
  const lines = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-append-'))
    file = path.join(dir, `${SESSION}.jsonl`)
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const question = { type: 'user', uuid: 'u1', parentUuid: null, isSidechain: false, message: { role: 'user', content: 'Plan the pilot' } }
  const answer = {
    type: 'assistant', uuid: 'a1', parentUuid: 'u1', isSidechain: false, userType: 'external', entrypoint: 'sdk-ts',
    cwd: '/workspace', version: '2.1.336', gitBranch: 'HEAD', sessionId: 'the-session-it-was-forked-from',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Two weeks.' }] },
  }

  it('writes a user entry after the conversation\'s last entry, in that entry\'s terms', () => {
    write([question, answer])

    appendUserEntry(file, SESSION, 'Maya, can you cover Tuesday?', UUID)

    expect(lines()).toHaveLength(3)
    expect(lines()[2]).toEqual({
      parentUuid: 'a1', isSidechain: false, type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Maya, can you cover Tuesday?' }] },
      uuid: UUID, timestamp: expect.any(String), promptSource: 'sdk', queueTranscriptOnly: true,
      userType: 'external', entrypoint: 'sdk-ts', cwd: '/workspace', sessionId: SESSION, version: '2.1.336', gitBranch: 'HEAD',
    })
  })

  it('follows the conversation, not the bookkeeping or a subagent\'s entries written after it', () => {
    write([
      question, answer,
      { type: 'assistant', uuid: 'side-1', parentUuid: 'a1', isSidechain: true, message: { role: 'assistant', content: [] } },
      { type: 'atis-latch', sessionId: SESSION },
      { type: 'custom-title', uuid: 'title-1', customTitle: 'Pilot', sessionId: SESSION },
      { type: 'system', subtype: 'informational', uuid: 'note-1', content: 'Blocked by a hook' },
      // What the host records of a message that went out of band: shown, and no part of the conversation.
      { type: 'assistant', uuid: 'out-of-band', parentUuid: null, message: { content: [] } },
    ])

    appendUserEntry(file, SESSION, 'ok', UUID)
    expect(lines().at(-1)).toMatchObject({ uuid: UUID, parentUuid: 'a1' })
  })

  it('chains one append after another', () => {
    write([question, answer])

    appendUserEntry(file, SESSION, 'first', 'r1')
    appendUserEntry(file, SESSION, 'second', 'r2')

    expect(lines().slice(2).map((entry) => [entry.uuid, entry.parentUuid])).toEqual([['r1', 'a1'], ['r2', 'r1']])
  })

  it('starts a new line when the last one has no newline yet', () => {
    write([question, answer], '')

    appendUserEntry(file, SESSION, 'ok', UUID)
    expect(lines().map((entry) => entry.uuid)).toEqual(['u1', 'a1', UUID])
  })

  it('follows the first message of a conversation that has no other, and a compaction boundary', () => {
    write([question])
    appendUserEntry(file, SESSION, 'first', 'r1')
    expect(lines().at(-1)).toMatchObject({ uuid: 'r1', parentUuid: 'u1' })

    write([question, answer, { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null, isSidechain: false }])
    appendUserEntry(file, SESSION, 'second', 'r2')
    expect(lines().at(-1)).toMatchObject({ uuid: 'r2', parentUuid: 'boundary' })
  })

  it('finds the last entry when it is longer than the first read', () => {
    const image = { ...answer, uuid: 'a2', parentUuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] } }
    write([question, answer, image])

    appendUserEntry(file, SESSION, 'ok', UUID)
    expect(lines().at(-1)).toMatchObject({ uuid: UUID, parentUuid: 'a2' })
  })

  it('fails, writing nothing, when the transcript holds no conversation or does not exist', () => {
    write([{ type: 'custom-title', uuid: 'title-1', customTitle: 'Pilot' }])
    const before = fs.readFileSync(file, 'utf8')
    expect(() => appendUserEntry(file, SESSION, 'ok', UUID)).toThrow('no conversation')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)

    fs.rmSync(file)
    expect(() => appendUserEntry(file, SESSION, 'ok', UUID)).toThrow()
    expect(fs.existsSync(file)).toBe(false)
  })
})
