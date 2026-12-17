import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { eq } from 'drizzle-orm'
import { transcriptPath } from './session-store'
import { sideChatPrompt } from '@shared/lib/services/side-chat-context'
import { tagSessionSend } from '@shared/lib/services/session-send-identity'
import { decodeMediaRef } from '@shared/lib/services/session-media'
import { addThreadReply } from '@shared/lib/session-threads/thread-service'
import { prepareReference, readSharedSideChat } from '@shared/lib/services/side-chat-reference'
import { transcriptSenders } from '@shared/lib/services/message-author-annotation-service'
import * as schema from '@shared/lib/db/schema'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

let testDb: AppDatabase
let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

import { ensureDirectory, getAgentDir, getAgentInstructionsPath } from '@shared/lib/utils/file-storage'
import { BaseAgentActor } from './base-agent-actor'
import { LocalAgentActor, type LocalActorParts } from './local-agent-actor'
import { createRecordingHostPort } from './testing/recording-host-port'

let dataDir: string
let previousDataDir: string | undefined

/** A container layer whose agents have no container running. */
const parts = () =>
  ({
    containers: {
      createRuntime: () => ({
        isStopping: () => false,
        isStarting: () => false,
        noteSessionActivity: vi.fn(),
        syncAgentStatus: async () => ({ status: 'stopped', port: null }),
        getCachedInfo: () => ({ status: 'stopped', port: null }),
        getClient: async () => ({ isDefinitelyStopped: async () => true }),
        dispose: () => {},
      }),
    },
    host: createRecordingHostPort().port,
  }) as unknown as LocalActorParts

async function writeAgentDirectory(slug: string): Promise<void> {
  await ensureDirectory(path.join(getAgentDir(slug), 'workspace'))
  await fs.promises.writeFile(getAgentInstructionsPath(slug), '---\nname: Research\n---\nBody')
}

const sessionsOf = (slug: string) =>
  testDb.select().from(schema.agentSessions).where(eq(schema.agentSessions.agentSlug, slug)).all()

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-agent-actor-test-'))
  previousDataDir = process.env.SUPERAGENT_DATA_DIR
  process.env.SUPERAGENT_DATA_DIR = dataDir
})

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.SUPERAGENT_DATA_DIR
  else process.env.SUPERAGENT_DATA_DIR = previousDataDir
  await handle.close()
  await fs.promises.rm(dataDir, { recursive: true, force: true })
})

describe('LocalAgentActor', () => {
  it('is the base actor, kept on this machine', async () => {
    const actor = new LocalAgentActor('research', parts())
    await actor.ready()

    expect(actor).toBeInstanceOf(BaseAgentActor)
    await actor.dispose()
  })

  it('rechecks only the source row on repeat thread replies and rejects a removed source', async () => {
    await writeAgentDirectory('research')
    const actor = new LocalAgentActor('research', parts())
    await actor.ready()
    try {
      const path = transcriptPath(actor.store, 'parent')
      const uuid = crypto.randomUUID()
      const source = JSON.stringify({ type: 'assistant', uuid, message: { content: 'Source' } }) + '\n'
      const later = JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), message: { content: 'x'.repeat(200_000) } }) + '\n'
      await actor.store.files.putDoc(path, source + later)
      const lookup = () => actor.messages.findLastEntry('parent', { kind: 'message', uuid })
      expect(await lookup()).toMatchObject({ uuid })
      const open = actor.store.files.open.bind(actor.store.files)
      const lengths: number[] = []
      vi.spyOn(actor.store.files, 'open').mockImplementation(async (...args) => {
        const file = await open(...args)
        const read = file.readAt.bind(file)
        file.readAt = (pos, len, signal) => {
          lengths.push(len)
          return read(pos, len, signal)
        }
        return file
      })
      expect(await lookup()).toMatchObject({ uuid })
      expect(lengths).toEqual([Buffer.byteLength(source)])
      await actor.store.files.putDoc(path, later + source)
      expect(await lookup()).toMatchObject({ uuid })
      await actor.store.files.putDoc(path, later)
      expect(await lookup()).toBeNull()
    } finally {
      await actor.dispose()
    }
  })

  it('limits thread pages, deltas and media refs to the committed child and its verified question', async () => {
    await writeAgentDirectory('research')
    const actor = new LocalAgentActor('research', parts())
    await actor.ready()
    try {
      const parentSessionId = 'parent'
      const anchorMessageUuid = crypto.randomUUID()
      const first = crypto.randomUUID()
      const stamp = new Date().toISOString()
      const scope = { parentSessionId }
      const discussionId = crypto.randomUUID()
      await actor.sessions.register(parentSessionId)
      await actor.sessions.register('child', 'Thread', {
        creationSetup: { userId: 'alice', requestId: crypto.randomUUID(), initialMessageUuid: first },
        sideChat: { parentSessionId, anchorMessageUuid, discussionId, pending: false },
      })
      const prompt = sideChatPrompt({ anchorMessageUuid, anchor: 'Parent only', recent: '', afterBoundary: '' }, parentSessionId, 'Question', true)
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(30000)])
      const tool = (id: string) => [
        { type: 'assistant', timestamp: stamp, uuid: crypto.randomUUID(),
          message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } },
        { type: 'user', timestamp: stamp, uuid: crypto.randomUUID(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id,
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }] }] } },
      ]
      const rows = [...tool('inherited'), { type: 'user', timestamp: stamp, uuid: first, message: { role: 'user', content: prompt } }, ...tool('own')]
      const path = transcriptPath(actor.store, 'child')
      await actor.store.files.putDoc(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
      const opts = { limit: 20, media: 'ref' as const }
      const page = await actor.messages.page('child', { ...scope, ...opts })
      expect(page.messages.map(m => m.id)).toEqual([first, rows[3].uuid])
      expect(JSON.stringify(page)).not.toMatch(/inherited|Parent only|AAAAAA/)
      const delta = await actor.messages.delta('child', { ...scope, after: first, media: 'ref' })
      expect(delta.messages).toEqual(page.messages)
      const refOf = (items: typeof page.messages) => {
        const item = items.find(m => m.type === 'assistant')
        if (item?.type !== 'assistant') throw new Error('Expected a tool call')
        const result: unknown = item.toolCalls[0].result
        if (!Array.isArray(result)) throw new Error('Expected an image block')
        return decodeMediaRef(result[0].id)!
      }
      const own = refOf(page.messages)
      const inherited = refOf((await actor.messages.page('child', opts)).messages)
      expect(await actor.messages.media('child', inherited, undefined, scope)).toBeUndefined()
      const image = await actor.messages.media('child', own, undefined, scope)
      expect(Buffer.from(await new Response(image!.stream).arrayBuffer())).toEqual(png)
      expect(await actor.messages.media('child', own, undefined, { parentSessionId: 'other' })).toBeUndefined()
      await actor.sessions.updateMetadata('child', { sideChat: { ...scope, anchorMessageUuid, discussionId, pending: true } })
      expect((await actor.messages.page('child', { ...scope, ...opts })).messages).toEqual([])
      expect((await actor.messages.delta('child', { ...scope, after: first })).resync).toBe(true)
      expect(await actor.messages.media('child', own, undefined, scope)).toBeUndefined()
    } finally {
      await actor.dispose()
    }
  })

  it('keeps a queued live link tied to its author and discussion after materialization', async () => {
    await writeAgentDirectory('research')
    const actor = new LocalAgentActor('research', parts())
    await actor.ready()
    try {
      const sessionId = 'parent'
      const anchorMessageUuid = crypto.randomUUID()
      const discussionId = crypto.randomUUID()
      const messageUuid = crypto.randomUUID()
      const userId = 'alice'
      const key = { agentSlug: actor.slug, sessionId, discussionId }
      const timestamp = new Date().toISOString()
      const path = transcriptPath(actor.store, sessionId)
      await testDb.insert(schema.agents).values({ slug: actor.slug, name: 'Research', createdAt: new Date(), runtime: 'local' })
      await testDb.insert(schema.user).values({ id: userId, name: 'Alice', email: 'alice@example.com' })
      await testDb.insert(schema.messageAuthor).values([anchorMessageUuid, messageUuid].map(id => ({ id, agentSlug: actor.slug, userId, sessionId })))
      await actor.store.files.putDoc(path, JSON.stringify({ type: 'user', uuid: anchorMessageUuid, sessionId, timestamp, message: { content: 'Question' } }) + '\n')
      const add = (text: string) => addThreadReply({ ...key, requestId: crypto.randomUUID(), anchorMessageUuid, text, userId, taggedUserIds: [] })
      await add('Initial reply')
      const suffix = await prepareReference(actor, sessionId, messageUuid, {
        version: 2, discussionId,
      })
      expect(suffix).toContain('Shared thread v2')
      await add('Added later')
      const prompt = tagSessionSend(messageUuid, 'Review' + suffix)
      const source_uuid = crypto.randomUUID()
      await actor.store.files.append(path, JSON.stringify({ type: 'attachment', uuid: crypto.randomUUID(), sessionId, timestamp,
        attachment: { type: 'queued_command', source_uuid, commandMode: 'prompt', prompt } }) + '\n')
      const [share] = (await actor.messages.page(sessionId, { limit: 1 })).messages
      expect(share.id).toBe(messageUuid)
      expect((await transcriptSenders(actor.slug, sessionId, [share.id])).get(share.id)).toMatchObject({ name: 'Alice' })
      expect(await readSharedSideChat(actor, sessionId, source_uuid)).toBeNull()
      expect(await readSharedSideChat(actor, sessionId, messageUuid)).toMatchObject({
        kind: 'thread', turns: [{ text: 'Initial reply' }, { text: 'Added later' }],
      })
      expect(await actor.messages.remove(sessionId, messageUuid)).toBe(true)
      expect(await readSharedSideChat(actor, sessionId, messageUuid)).toBeNull()
    } finally {
      await actor.dispose()
    }
  })

  describe('delete', () => {
    it("removes the agent's directory and its session index, and nothing of another agent", async () => {
      await writeAgentDirectory('research')
      await writeAgentDirectory('writer')
      await testDb.insert(schema.agentSessions).values([
        { agentSlug: 'research', sessionId: 's1', metadata: '{"name":"Its session"}' },
        { agentSlug: 'research', sessionId: 's2', metadata: null, transcriptMtimeMs: 1, transcriptBirthtimeMs: 0, transcriptSize: 1 },
        { agentSlug: 'writer', sessionId: 's1', metadata: '{"name":"Another agent\'s"}' },
      ]).run()
      const actor = new LocalAgentActor('research', parts())
      await actor.ready()

      await actor.delete()

      expect(fs.existsSync(getAgentDir('research'))).toBe(false)
      expect(await sessionsOf('research')).toEqual([])
      expect(fs.existsSync(getAgentDir('writer'))).toBe(true)
      expect(await sessionsOf('writer')).toHaveLength(1)
      await actor.dispose()
    })

    it('succeeds for an agent that stored nothing', async () => {
      const actor = new LocalAgentActor('research', parts())
      await actor.ready()

      await expect(actor.delete()).resolves.toBeUndefined()
      await actor.dispose()
    })

    it('fails with its session index still there when the directory cannot be removed, so the delete can be tried again', async () => {
      await writeAgentDirectory('research')
      await testDb.insert(schema.agentSessions).values({ agentSlug: 'research', sessionId: 's1', metadata: '{"name":"Its session"}' }).run()
      const actor = new LocalAgentActor('research', parts())
      await actor.ready()
      // A read-only parent refuses to unlink the agent directory itself.
      const agentsDir = path.dirname(getAgentDir('research'))
      await fs.promises.chmod(agentsDir, 0o555)

      try {
        await expect(actor.delete()).rejects.toThrow()
        expect(fs.existsSync(getAgentDir('research'))).toBe(true)
        expect(await sessionsOf('research')).toHaveLength(1)
      } finally {
        await fs.promises.chmod(agentsDir, 0o755)
      }

      await actor.delete()
      expect(fs.existsSync(getAgentDir('research'))).toBe(false)
      expect(await sessionsOf('research')).toEqual([])
      await actor.dispose()
    })
  })
})
