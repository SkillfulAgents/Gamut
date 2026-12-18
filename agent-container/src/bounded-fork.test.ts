import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { forkSession } from '@anthropic-ai/claude-agent-sdk'
import { verifyForkBoundary } from './fork-timestamps'

// Exercise the pinned SDK's local file operation, including its UUID rewrites.
// No provider, running CLI or user's real session directory is involved.
it('forks two siblings through a completed answer while a later tool is pending', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bounded-fork-sdk-'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', root)
  try {
    const dir = '/workspace'
    const project = join(root, 'projects', '-workspace')
    mkdirSync(project, { recursive: true })
    const sessionId = randomUUID()
    const uuids = Array.from({ length: 4 }, () => randomUUID())
    const transcript =
      ['user', 'assistant', 'user', 'assistant']
        .map((type, index) =>
          JSON.stringify({
            type,
            sessionId,
            uuid: uuids[index],
            parentUuid: uuids[index - 1] ?? null,
            timestamp: new Date().toISOString(),
            cwd: dir,
            isSidechain: false,
            message: {
              role: type,
              content: index === 3 ? [{ type: 'tool_use', id: 'pending', name: 'Read', input: {} }] : 'text-' + index,
            },
          }),
        )
        .join('\n') + '\n'
    const file = (id: string) => join(project, id + '.jsonl')
    writeFileSync(file(sessionId), transcript)
    const siblings = await Promise.all([1, 2].map(() => forkSession(sessionId, { dir, upToMessageId: uuids[1] })))
    expect(siblings[0].sessionId).not.toEqual(siblings[1].sessionId)
    for (const child of siblings) {
      const copy = readFileSync(file(child.sessionId), 'utf8')
      expect(copy).toContain('text-1')
      expect(copy).not.toContain('text-2')
      expect(copy).not.toContain('pending')
      expect(() => verifyForkBoundary(copy, sessionId, uuids[1])).not.toThrow()
      expect(() => verifyForkBoundary(copy, sessionId, uuids[0])).toThrow()
      expect(() => verifyForkBoundary(copy, randomUUID(), uuids[1])).toThrow()
    }
    expect(readFileSync(file(sessionId), 'utf8')).toBe(transcript)
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

it('ends at the requested answer whatever records the SDK adds after it, and never past it', () => {
  const sessionId = randomUUID()
  const messageUuid = randomUUID()
  const copied = (type: string, from: string) =>
    ({ type, uuid: randomUUID(), timestamp: new Date().toISOString(), forkedFrom: { sessionId, messageUuid: from } })
  const lines = (...entries: object[]) => entries.map((entry) => JSON.stringify(entry)).join('\n')
  const answer = copied('assistant', messageUuid)
  // What forkSession appends after the copies, as of the pinned SDK.
  const bookkeeping = [
    { type: 'content-replacement', sessionId, replacements: [] },
    { type: 'atis-latch', sessionId, atis: true },
    { type: 'tools-used', sessionId, tools: ['Bash'] },
    { type: 'data-flow-records', v: 1, sessionId, records: [], snapshot: true },
    { type: 'derived-from', v: 1, sessionId, sessions: [] },
    { type: 'a-record-a-later-sdk-adds', sessionId },
    { type: 'custom-title', sessionId, customTitle: 'Test (fork)' },
  ]

  expect(() => verifyForkBoundary(lines(copied('user', randomUUID()), answer, ...bookkeeping), sessionId, messageUuid)).not.toThrow()
  // A line copied after the answer means the boundary was not honored.
  for (const type of ['user', 'attachment', 'assistant', 'system']) {
    expect(() => verifyForkBoundary(lines(answer, copied(type, randomUUID()), ...bookkeeping), sessionId, messageUuid)).toThrow()
  }
  // The boundary is an answer of this source, not any line with that id.
  expect(() => verifyForkBoundary(lines(copied('user', messageUuid)), sessionId, messageUuid)).toThrow()
  expect(() => verifyForkBoundary(lines(answer), randomUUID(), messageUuid)).toThrow()
  expect(() => verifyForkBoundary(lines(...bookkeeping), sessionId, messageUuid)).toThrow()
  expect(() => verifyForkBoundary(lines(answer) + '\nnot json', sessionId, messageUuid)).toThrow()
})

it('publishes a bounded SDK fork only under the reserved host ID, without clobbering any transcript', async () => {
  const { writeBoundedFork } = await import('./bounded-fork')
  const root = mkdtempSync(join(tmpdir(), 'reserved-fork-'))
  try {
    const source = randomUUID()
    const target = randomUUID()
    const boundary = randomUUID()
    const ids = [randomUUID(), boundary, randomUUID()]
    const original =
      ids
        .map((uuid, i) =>
          JSON.stringify({
            type: i === 1 ? 'assistant' : 'user',
            sessionId: source,
            uuid,
            parentUuid: ids[i - 1] ?? null,
            timestamp: new Date().toISOString(),
            cwd: '/workspace',
            isSidechain: false,
            message: { role: i === 1 ? 'assistant' : 'user', content: 'turn-' + i },
          }),
        )
        .join('\n') + '\n'
    writeFileSync(join(root, source + '.jsonl'), original)
    await writeBoundedFork(root, '/workspace', source, boundary, target)
    const copy = readFileSync(join(root, target + '.jsonl'), 'utf8')
    expect(copy).not.toContain('turn-2')
    expect(copy).toContain('turn-1')
    for (const line of copy.trim().split('\n')) expect(JSON.parse(line).sessionId).toBe(target)
    expect(() => verifyForkBoundary(copy, source, boundary)).not.toThrow()
    await expect(writeBoundedFork(root, '/workspace', source, boundary, target)).rejects.toThrow()
    expect(readFileSync(join(root, target + '.jsonl'), 'utf8')).toBe(copy)
    expect(readFileSync(join(root, source + '.jsonl'), 'utf8')).toBe(original)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
