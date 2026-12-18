// A thread is a child session: what the agent's actor does differently for one, on a real
// workspace. Listing, reads, the fork boundary and what the parent's viewers are told.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('@shared/lib/agent-actor/db-session-index-storage', async () =>
  (await import('@shared/lib/agent-actor/testing/in-memory-session-index-storage')).inMemorySessionIndexModule())
vi.mock('@shared/lib/config/settings', () => ({
  getSettings: () => ({}),
  getAgentCapabilitySettings: () => ({ subagents: 'allow', workflows: 'review' }),
  getModelCatalogSettings: () => ({}),
}))
vi.mock('@shared/lib/services/session-activity', () => ({
  recordSessionActivity: vi.fn(),
  recordProvisionalSessionActivity: (_store: unknown, _id: string, at: number) => ({ recordedAtMs: at, previousMs: null }),
  revertSessionActivity: vi.fn(),
}))
// The agent's workspace is this test's temporary directory.
const dir = vi.hoisted(() => ({ workspace: '' }))
vi.mock('@shared/lib/utils/file-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/lib/utils/file-storage')>()),
  getAgentWorkspaceDir: () => dir.workspace,
}))

import { backgroundSettled } from '@shared/lib/background'
import { LocalAgentActor, type LocalActorParts } from './local-agent-actor'
import type { SessionEvent } from './live/session-channel'
import { CLI_TRANSCRIPTS_DIR } from './session-store'
import { createStreamClient } from './testing/live-sessions-harness'
import { createRecordingHostPort } from './testing/recording-host-port'

const PARENT = '0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4'
const THREAD = '1c7a2e3f-4d5b-4c6d-9e7f-8091a2b3c4d5'
const PLAIN_FORK = '2d8b3f40-5e6c-4d7e-af80-91a2b3c4d5e6'
const QUESTION = '3e9c4051-6f7d-4e8f-b091-a2b3c4d5e6f7'
const ANSWER = '4fad5162-708e-4f90-8102-b3c4d5e6f708'

let workspace: string
const transcriptFile = (id: string) => path.join(workspace, CLI_TRANSCRIPTS_DIR, `${id}.jsonl`)
const writeTranscript = (id: string, rows: object[]) =>
  fs.writeFileSync(transcriptFile(id), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')

const client = {
  releaseSession: vi.fn(async () => true),
  deleteSession: vi.fn(async () => true),
  isDefinitelyStopped: vi.fn(async () => false),
  getInfoFromRuntime: vi.fn(async () => ({ status: 'running', port: 4321 })),
  forkSession: vi.fn(async (_sessionId: string, _upToMessageId?: string) => ({ id: 'named-by-container' })),
}

const deps = () =>
  ({
    containers: {
      createRuntime: () => ({
        isStopping: () => false,
        syncAgentStatus: async () => ({ status: 'running', port: 4321 }),
        dispose: () => {},
        getClient: () => client,
        getCachedInfo: () => ({ status: 'running', port: 4321 }),
        noteSessionActivity: vi.fn(),
      }),
    },
    host: createRecordingHostPort().port,
  }) as unknown as LocalActorParts

const question = (uuid: string, sessionId: string, text: string, extra: object = {}) =>
  ({ type: 'user', uuid, parentUuid: null, sessionId, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: text }, ...extra })
const answer = (uuid: string, sessionId: string, text: string, extra: object = {}) => ({
  type: 'assistant', uuid, parentUuid: null, sessionId, timestamp: '2026-01-01T00:00:01.000Z',
  message: { role: 'assistant', id: `msg-${uuid}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...extra,
})
/** A copy of the parent's two rows as a fork writes them, then one exchange of the session's own. */
const forkRows = (sessionId: string) => [
  question('copy-question', sessionId, 'What is the plan?', { forkedFrom: { sessionId: PARENT, messageUuid: QUESTION } }),
  answer('copy-answer', sessionId, 'Ship on Friday.', { forkedFrom: { sessionId: PARENT, messageUuid: ANSWER } }),
  question('own-question', sessionId, 'Why Friday?'),
  answer('own-answer', sessionId, 'The freeze starts Monday.'),
]

/** A parent with one finished exchange, a thread on its answer, and an ordinary fork of it. */
async function seed(actor: LocalAgentActor) {
  writeTranscript(PARENT, [question(QUESTION, PARENT, 'What is the plan?'), answer(ANSWER, PARENT, 'Ship on Friday.')])
  writeTranscript(THREAD, forkRows(THREAD))
  writeTranscript(PLAIN_FORK, forkRows(PLAIN_FORK))
  await actor.sessions.register(PARENT, 'Planning')
  await actor.sessions.register(THREAD, 'Ship on Friday.', { thread: { parentSessionId: PARENT, anchorMessageUuid: ANSWER } })
  await actor.sessions.register(PLAIN_FORK, 'Planning (fork)', { forkedFromSessionId: PARENT })
}

/** What a viewer of the session's stream hears from now on. */
function heardOn(actor: LocalAgentActor, sessionId: string): SessionEvent[] {
  const events: SessionEvent[] = []
  actor.state.sessions.listen(sessionId, (event) => events.push(event))
  return events
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'session-threads-'))
  dir.workspace = workspace
  fs.mkdirSync(path.dirname(transcriptFile(PARENT)), { recursive: true })
  vi.clearAllMocks()
})

afterEach(async () => {
  await backgroundSettled()
  vi.restoreAllMocks()
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe('a thread of a session', () => {
  it('is listed under its parent and nowhere else, and stays a session by id', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)

    expect((await actor.sessions.list()).map((s) => s.id).sort()).toEqual([PARENT, PLAIN_FORK].sort())
    expect((await actor.sessions.listByIds([PARENT, THREAD])).map((s) => s.id)).toEqual([PARENT])
    expect([...(await actor.sessions.summary()).sessionIds].sort()).toEqual([PARENT, PLAIN_FORK].sort())

    expect(await actor.sessions.threads(PARENT)).toEqual([
      expect.objectContaining({ id: THREAD, name: 'Ship on Friday.', anchorMessageUuid: ANSWER }),
    ])
    expect(await actor.sessions.threads(THREAD)).toEqual([])
    expect(await actor.sessions.isKnown(THREAD)).toBe(true)
    expect((await actor.sessions.getWithMetadata(THREAD))?.metadata?.thread).toEqual({ parentSessionId: PARENT, anchorMessageUuid: ANSWER })
  })

  it('reads as what was said in it, while an ordinary fork reads with what it copied', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)
    const ids = (read: { messages: { id: string }[] }) => read.messages.map((message) => message.id)

    const page = await actor.messages.page(THREAD, { limit: 20 })
    expect(ids(page)).toEqual(['own-question', 'own-answer'])
    expect(page.nextCursor).toBeNull()
    expect(ids(await actor.messages.delta(THREAD, { after: 'own-question' }))).toEqual(['own-question', 'own-answer'])

    expect(ids(await actor.messages.page(PLAIN_FORK, { limit: 20 }))).toEqual(['copy-question', 'copy-answer', 'own-question', 'own-answer'])
  })

  it('finds where a thread on a message would end its copy', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)

    expect(await actor.messages.threadForkBoundary(PARENT, QUESTION)).toEqual({ kind: 'found', upToMessageId: ANSWER, anchorText: 'What is the plan?', endsAtUnansweredRequest: false })
    expect(await actor.messages.threadForkBoundary(PARENT, 'not-a-message')).toEqual({ kind: 'anchor-missing' })

    // A second prompt and the answer being written to it: a thread on the prompt
    // ends with it, and there is none on the answer until its turn ends.
    const prompt = '6b1c7384-92a0-4b12-a324-d5e6f708192a'
    const running = '5a0b6273-819f-4a01-9213-c4d5e6f70819'
    fs.appendFileSync(transcriptFile(PARENT), [
      question(prompt, PARENT, 'Check the file'),
      { ...answer(running, PARENT, 'Looking.'), message: { role: 'assistant', id: 'msg-running', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }] } },
    ].map((row) => JSON.stringify(row) + '\n').join(''))
    expect(await actor.messages.threadForkBoundary(PARENT, prompt)).toEqual({ kind: 'found', upToMessageId: prompt, anchorText: 'Check the file', endsAtUnansweredRequest: true })
    expect(await actor.messages.threadForkBoundary(PARENT, running)).toEqual({ kind: 'not-ready' })
  })

  it('forks through one message', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)

    expect(await actor.sessions.fork(PARENT, ANSWER)).toEqual({ id: 'named-by-container' })
    expect(client.forkSession).toHaveBeenCalledWith(PARENT, ANSWER)
  })

  it('tells its parent\'s viewers when it is renamed, deleted, or starts or ends a turn, and tells them nothing of its content', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)
    const parent = heardOn(actor, PARENT)
    const heard = async () => {
      await backgroundSettled()
      return parent.splice(0)
    }

    await actor.sessions.rename(THREAD, 'Why Friday')
    expect(await heard()).toEqual([{ type: 'threads_updated' }])

    actor.state.sessions.emit(THREAD, { type: 'session_active', isActive: true })
    expect(await heard()).toEqual([{ type: 'threads_updated' }])
    actor.state.sessions.emit(THREAD, { type: 'stream_delta', text: 'The freeze' })
    expect(await heard()).toEqual([])
    actor.state.sessions.emit(THREAD, { type: 'session_idle', isActive: false })
    expect(await heard()).toEqual([{ type: 'threads_updated' }])
    actor.state.sessions.emit(THREAD, { type: 'session_error', error: 'connection lost', isActive: false })
    expect(await heard()).toEqual([{ type: 'threads_updated' }])

    expect(await actor.sessions.delete(THREAD)).toBe(true)
    expect(await heard()).toEqual([{ type: 'threads_updated' }])
    expect(await actor.sessions.threads(PARENT)).toEqual([])
  })

  it('tells its parent\'s viewers when it starts waiting on someone', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)
    const stream = createStreamClient()
    await actor.state.sessions.subscribe(THREAD, stream, THREAD)
    actor.state.sessions.markActive(THREAD)
    await backgroundSettled()
    const parent = heardOn(actor, PARENT)

    // The agent asks the person a question, as the container streams it.
    stream.emit({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'AskUserQuestion' } } })
    stream.emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: JSON.stringify({ questions: [{ question: 'Pick?', header: 'Q', options: [], multiSelect: false }] }) } } })
    stream.emit({ type: 'stream_event', event: { type: 'content_block_stop' } })
    await backgroundSettled()

    expect(actor.state.sessions.isAwaitingInput(THREAD)).toBe(true)
    expect(parent).toEqual([{ type: 'threads_updated' }])
    actor.state.sessions.unsubscribe(THREAD)
  })

  it('tells nobody when an ordinary session is renamed, deleted, or starts and ends a turn', async () => {
    const actor = new LocalAgentActor('agent', deps())
    await seed(actor)
    const parent = heardOn(actor, PARENT)

    await actor.sessions.rename(PLAIN_FORK, 'Renamed')
    actor.state.sessions.emit(PLAIN_FORK, { type: 'session_active', isActive: true })
    actor.state.sessions.emit(PLAIN_FORK, { type: 'session_idle', isActive: false })
    await actor.sessions.delete(PLAIN_FORK)
    await backgroundSettled()

    expect(parent).toEqual([])
  })
})
