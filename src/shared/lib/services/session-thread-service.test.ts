// @libsql-must-pass
// A thread from end to end on a real workspace: the agent's actor, its session index and the
// transcript readers are real, and the container is the mock client, which forks as the SDK does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { perTestDatabase } from '@shared/lib/db/testing/per-test-database'

const database = perTestDatabase()
vi.mock('@shared/lib/db', () => ({ get db() { return database.db } }))
vi.mock('@shared/lib/config/settings', () => ({
  getSettings: async () => ({}),
  getAgentCapabilitySettings: () => ({ subagents: 'allow', workflows: 'review' }),
  getModelCatalogSettings: () => ({}),
}))
// The delete of a session finds its agent in the catalog: this one.
vi.mock('@shared/lib/agent-actor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/agent-actor')>()),
  agents: { require: async () => actor },
}))
vi.mock('@shared/lib/services/session-activity', () => ({
  recordSessionActivity: vi.fn(),
  recordProvisionalSessionActivity: (_store: unknown, _id: string, at: number) => ({ recordedAtMs: at, previousMs: null }),
  revertSessionActivity: vi.fn(),
}))

import { backgroundSettled } from '@shared/lib/background'
import { LocalAgentActor, type LocalActorParts } from '@shared/lib/agent-actor/local-agent-actor'
import type { SessionEvent } from '@shared/lib/agent-actor/live/session-channel'
import { createRecordingHostPort } from '@shared/lib/agent-actor/testing/recording-host-port'
import { MockContainerClient } from '@shared/lib/container/mock-container-client'
import { createNotification } from './notification-service'
import { createSessionThread, listSessionThreads } from './session-thread-service'

const AGENT = 'agent-a'
let dataDir: string
let priorDataDir: string | undefined
let client: MockContainerClient
let actor: LocalAgentActor

beforeEach(async () => {
  dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'session-thread-'))
  priorDataDir = process.env.SUPERAGENT_DATA_DIR
  process.env.SUPERAGENT_DATA_DIR = dataDir
  // The mock's scripted replies run on timers: none is wanted here.
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  client = new MockContainerClient({ agentId: AGENT })
  actor = new LocalAgentActor(AGENT, {
    containers: {
      createRuntime: () => ({
        isStopping: () => false,
        syncAgentStatus: async () => ({ status: 'running', port: 4321 }),
        dispose: () => {},
        ensureRunning: async () => client,
        getClient: () => client,
        getCachedInfo: () => ({ status: 'running', port: 4321 }),
        getHealthWarnings: () => [],
        getMissingDrives: () => [],
        isStale: () => false,
        idleSince: () => null,
        noteSessionActivity: vi.fn(),
      }),
    },
    host: createRecordingHostPort().port,
  } as unknown as LocalActorParts)
})

afterEach(async () => {
  await backgroundSettled()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (priorDataDir === undefined) delete process.env.SUPERAGENT_DATA_DIR
  else process.env.SUPERAGENT_DATA_DIR = priorDataDir
  await fs.promises.rm(dataDir, { recursive: true, force: true })
})

/** A session with two finished exchanges, as the mock container writes them. */
async function parentSession() {
  const { id } = await client.createSession({ initialMessage: 'hi' })
  const uuids = { question: randomUUID(), answer: randomUUID(), later: randomUUID(), laterAnswer: randomUUID() }
  const row = (type: 'user' | 'assistant', uuid: string, text: string) =>
    client.writeJsonlEntry(id, { type, uuid, timestamp: new Date().toISOString(), message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] } })
  row('user', uuids.question, 'What is the plan?')
  row('assistant', uuids.answer, 'Ship on Friday.')
  row('user', uuids.later, 'And after that?')
  row('assistant', uuids.laterAnswer, 'Rest.')
  await actor.sessions.register(id, 'Planning', { model: 'claude-sonnet-5', effort: 'high', llmProviderId: 'conn-1' })
  return { id, ...uuids }
}

const ids = (read: { messages: { id: string }[] }) => read.messages.map((message) => message.id)

describe('a thread on a message of a session', () => {
  it('is a hidden copy of the session through that message\'s turn, which reads as empty until someone replies', async () => {
    const parent = await parentSession()
    const heard: SessionEvent[] = []
    actor.state.sessions.listen(parent.id, (event) => heard.push(event))
    const delivered = vi.spyOn(actor.messages, 'deliver')

    const thread = await createSessionThread(actor, parent.id, parent.answer)

    if ('error' in thread) throw new Error(thread.error)
    expect(thread).toEqual({ id: expect.any(String), anchorMessageUuid: parent.answer, name: 'Ship on Friday.' })
    expect(heard).toEqual([{ type: 'threads_updated' }])
    // The copy ends with an answer: nothing in it is left for the thread's agent to carry out, so no note is written.
    expect(delivered).not.toHaveBeenCalled()

    // The copy holds the first exchange and nothing said after it.
    const copy = (await fs.promises.readFile(path.join(dataDir, 'agents', AGENT, 'workspace', '.claude', 'projects', '-workspace', `${thread.id}.jsonl`), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as { forkedFrom: { messageUuid: string } })
    expect(copy.map((line) => line.forkedFrom.messageUuid)).toEqual([parent.question, parent.answer])

    // No session list holds it; its parent's thread list does, with the parent's model, effort and connection.
    expect((await actor.sessions.list()).map((s) => s.id)).toEqual([parent.id])
    expect((await actor.sessions.summary()).sessionIds).toEqual([parent.id])
    expect(await actor.sessions.metadata(thread.id)).toMatchObject({
      thread: { parentSessionId: parent.id, anchorMessageUuid: parent.answer }, model: 'claude-sonnet-5', effort: 'high', llmProviderId: 'conn-1',
    })
    // The first request to the agent names the thread, as a new session's first message does.
    expect(await actor.sessions.takeDeferredNaming(thread.id)).toBe(true)
    expect(await listSessionThreads(actor, parent.id, 'alice')).toEqual([
      expect.objectContaining({ id: thread.id, anchorMessageUuid: parent.answer, name: 'Ship on Friday.', isActive: false, isAwaitingInput: false, hasUnread: false }),
    ])

    // Nothing was said in it yet; then a reply and its answer are all it shows.
    expect(await actor.messages.page(thread.id, { limit: 20 })).toEqual({ messages: [], nextCursor: null })
    const reply = randomUUID()
    client.writeJsonlEntry(thread.id, { type: 'user', uuid: reply, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Why Friday?' } })
    const page = await actor.messages.page(thread.id, { limit: 20 })
    expect(ids(page)).toEqual([reply])
    expect(page.nextCursor).toBeNull()

    // The agent finishing in the thread is unread there, for whoever lists the parent's threads.
    await createNotification({ type: 'session_complete', agentSlug: AGENT, sessionId: thread.id, title: 't', body: 'b' })
    expect(await listSessionThreads(actor, parent.id, 'alice')).toEqual([expect.objectContaining({ id: thread.id, hasUnread: true })])

    // A thread has no threads, and the parent is untouched.
    expect(await createSessionThread(actor, thread.id, reply)).toEqual({ status: 404, error: 'Session not found' })
    expect(ids(await actor.messages.page(parent.id, { limit: 20 }))).toEqual([parent.question, parent.answer, parent.later, parent.laterAnswer])
  })

  it('says the agent has joined once a reply was sent for it, and not for replies among people', async () => {
    const parent = await parentSession()
    const thread = await createSessionThread(actor, parent.id, parent.answer)
    if ('error' in thread) throw new Error(thread.error)
    const heard: SessionEvent[] = []
    actor.state.sessions.listen(parent.id, (event) => heard.push(event))
    const joined = async () => {
      const [listed] = await listSessionThreads(actor, parent.id, 'alice') as { agentJoined: boolean }[]
      return [listed.agentJoined, (await actor.sessions.metadata(thread.id))?.thread?.agentJoined ?? false]
    }
    const context = { sender: { type: 'human' as const } }
    expect(await joined()).toEqual([false, false])

    // A reply among people joins the transcript, starts no turn, and leaves the agent out.
    await actor.messages.deliver({ sessionId: thread.id, content: 'Does Tuesday work for everyone?', uuid: randomUUID(), options: { shouldQuery: false }, context })
    expect(await joined()).toEqual([false, false])
    // The parent's viewers hear of the reply: their list orders threads by activity.
    expect(heard.splice(0)).toEqual([{ type: 'threads_updated' }])

    // The first reply for the agent joins it: the list and the thread's own session both say so.
    await actor.messages.deliver({ sessionId: thread.id, content: '@Scout why Friday?', uuid: randomUUID(), context })
    await backgroundSettled()
    expect(await joined()).toEqual([true, true])
    expect(heard).toContainEqual({ type: 'threads_updated' })
  })

  it('on a user message, copies through the answer it got', async () => {
    const parent = await parentSession()

    const thread = await createSessionThread(actor, parent.id, parent.later)

    if ('error' in thread) throw new Error(thread.error)
    expect(thread.name).toBe('And after that?')
    const copy = await fs.promises.readFile(path.join(dataDir, 'agents', AGENT, 'workspace', '.claude', 'projects', '-workspace', `${thread.id}.jsonl`), 'utf8')
    expect(copy.trim().split('\n')).toHaveLength(4)
  })

  it('on a prompt whose answer has not finished, copies through the prompt and notes that the main session is on it, and refuses the unfinished answer', async () => {
    const parent = await parentSession()
    const [prompt, working] = [randomUUID(), randomUUID()]
    client.writeJsonlEntry(parent.id, { type: 'user', uuid: prompt, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Check the file' } })
    client.writeJsonlEntry(parent.id, {
      type: 'assistant', uuid: working, timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }] },
    })

    const delivered = vi.spyOn(actor.messages, 'deliver')

    const thread = await createSessionThread(actor, parent.id, prompt)

    if ('error' in thread) throw new Error(thread.error)
    expect(thread.name).toBe('Check the file')
    const copy = (await fs.promises.readFile(path.join(dataDir, 'agents', AGENT, 'workspace', '.claude', 'projects', '-workspace', `${thread.id}.jsonl`), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as { forkedFrom?: { messageUuid: string } })
    expect(copy.slice(0, -1).map((line) => line.forkedFrom?.messageUuid)).toEqual([parent.question, parent.answer, parent.later, parent.laterAnswer, prompt])
    // The copy ends with a request and no sign that it is being worked on: without the note,
    // the first reply here would make the thread's agent carry it out a second time.
    const note = '[SYSTEM] This is a side thread about the request above. The main session is already carrying that request out. Answer what is asked here about it; do not carry the request out again.'
    expect(copy.at(-1)).toMatchObject({ type: 'user', message: { role: 'user', content: note } })
    // Written for the transcript only: it asks the agent for no turn, and joins it to nothing.
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: thread.id, content: note, options: { shouldQuery: false } }))
    expect(await listSessionThreads(actor, parent.id, 'alice')).toEqual([expect.objectContaining({ id: thread.id, isActive: false, agentJoined: false })])

    expect(await createSessionThread(actor, parent.id, working)).toEqual({ status: 409, error: expect.stringContaining('finish') })
    expect(await actor.sessions.threads(parent.id)).toHaveLength(1)
  })

  it('leaves no thread behind when the note cannot be written', async () => {
    const parent = await parentSession()
    const prompt = randomUUID()
    client.writeJsonlEntry(parent.id, { type: 'user', uuid: prompt, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Check the file' } })
    vi.spyOn(client, 'sendMessage').mockRejectedValueOnce(new Error('container went away'))

    await expect(createSessionThread(actor, parent.id, prompt)).rejects.toThrow('container went away')

    // A thread on an unanswered request without its note would repeat the request: the copy is removed instead.
    expect(await actor.sessions.threads(parent.id)).toEqual([])
    const transcripts = await fs.promises.readdir(path.join(dataDir, 'agents', AGENT, 'workspace', '.claude', 'projects', '-workspace'))
    expect(transcripts.filter((name) => name.endsWith('.jsonl'))).toEqual([`${parent.id}.jsonl`])
  })

  it('leaves nothing behind when the message is unknown', async () => {
    const parent = await parentSession()

    expect(await createSessionThread(actor, parent.id, randomUUID())).toEqual({ status: 404, error: 'Message not found' })
    expect(await actor.sessions.threads(parent.id)).toEqual([])
  })
})
