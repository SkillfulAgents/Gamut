import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { forkSession } from '@anthropic-ai/claude-agent-sdk'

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
    }
    expect(readFileSync(file(sessionId), 'utf8')).toBe(transcript)
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

it('publishes a bounded SDK fork only under the reserved host ID, without clobbering any transcript', async () => {
  const { writeBoundedFork } = await import('./bounded-fork')
  const root = mkdtempSync(join(tmpdir(), 'reserved-fork-'))
  try {
    const source = randomUUID()
    const target = randomUUID()
    const boundary = randomUUID()
    const ids = [randomUUID(), boundary, randomUUID()]
    const sentAt = ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z']
    const original =
      ids
        .map((uuid, i) =>
          JSON.stringify({
            type: i === 1 ? 'assistant' : 'user',
            sessionId: source,
            uuid,
            parentUuid: ids[i - 1] ?? null,
            timestamp: sentAt[i],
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
    const copied = copy.trim().split('\n').map((line) => JSON.parse(line))
    for (const line of copied) expect(line.sessionId).toBe(target)
    // Each copied message keeps the time it was said, not the time of the fork.
    expect(copied.filter((line) => line.forkedFrom).map((line) => line.timestamp)).toEqual(sentAt.slice(0, 2))
    await expect(writeBoundedFork(root, '/workspace', source, boundary, target)).rejects.toThrow()
    expect(readFileSync(join(root, target + '.jsonl'), 'utf8')).toBe(copy)
    expect(readFileSync(join(root, source + '.jsonl'), 'utf8')).toBe(original)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
