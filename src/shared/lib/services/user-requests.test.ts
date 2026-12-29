// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { pendingUserInputRequestSchema, type PendingUserInputRequest } from '@shared/lib/tools/requests/request-schema'

let testDb: AppDatabase
let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

// One agent `a` with session s1: its blocking cards, machine and transcript.
const open = new Map<string, PendingUserInputRequest>()
const actor = {
  slug: 'a',
  inputs: {
    get: vi.fn(async (id: string) => open.get(id) ?? null),
    announce: vi.fn(async (_change: { type: 'created' | 'resolved'; request: PendingUserInputRequest; outcome?: string }) => {}),
  },
  container: {
    status: vi.fn(async () => ({ status: 'running' as 'running' | 'stopped', port: 1 })),
    isDefinitelyStopped: vi.fn(async () => false),
    start: vi.fn(async () => {}),
    fetch: vi.fn(async (_path: string, _init?: RequestInit) => new Response('{}')),
  },
  sessions: {
    live: vi.fn(async () => ({ streamAttached: true })),
    attach: vi.fn(async () => {}),
  },
  messages: {
    deliver: vi.fn(async (_request: { content: string; uuid: string; options?: { shouldQuery?: boolean } }) => ({ status: 'sent' })),
    findLastEntry: vi.fn(async (): Promise<unknown> => null),
  },
}
let agentGone = false
const agentLookup = vi.fn(async () => (agentGone ? null : actor))
vi.mock('@shared/lib/agent-actor', () => ({ agents: { get: () => agentLookup() } }))
const lookAgainSoon = vi.fn(async () => {})
// A sender that found the claim held: run by the test, as the timer would.
const contended: Array<() => Promise<void>> = []
vi.mock('./x-agent/wait-notices', async (original) => ({
  ...(await original<object>()),
  lookAgainSoon: () => lookAgainSoon(),
  afterContention: (run: () => Promise<void>) => contended.push(run),
}))
// The agent's try-lock, as `withClaim` takes it.
const held = new Set<string>()
vi.mock('@shared/lib/scheduler/wake-delivery', () => ({
  withClaim: async (_slug: string, key: string, fn: (a: typeof actor) => Promise<unknown>) => {
    if (held.has(key)) return { outcome: 'in-flight' }
    held.add(key)
    try {
      return await fn(actor)
    } finally {
      held.delete(key)
    }
  },
}))

import { WAITING_NOTE, answerNotice, closedNotice, type PersonAnswer } from '@shared/lib/tools/requests/answer-notice'
import { DeliveryError } from '@shared/lib/agent-actor/delivery-errors'
import { backgroundSettled } from '@shared/lib/background'
import { sessionWaits } from '@shared/lib/session-waits'
import { userRequestWaits } from '@shared/lib/session-waits/user-request-waits'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { closeUserRequestsOf, deliverUserAnswer, freeOpenedCall, openUserRequest, retryFailedAnswers, retryUserAnswers } from './user-requests'

const request = (fields: Record<string, unknown> = {}) => pendingUserInputRequestSchema.parse({
  id: 'call-1', kind: 'secret', scope: { sessionId: 's1' }, blocking: true, payload: { secretName: 'API_KEY', detached: true }, ...fields,
})
const blocking = () => request({ payload: { secretName: 'API_KEY' } })
const freed = () => actor.container.fetch.mock.calls.filter(([path]) => path === '/inputs/call-1/resolve').map(([, init]) => JSON.parse(String(init?.body)))

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  open.clear()
  contended.length = 0
  held.clear()
  agentGone = false
  vi.clearAllMocks()
})

afterEach(async () => {
  await handle.close()
})

/** The agent asked: the host opened the row, which announced its card, and freed the call. */
async function asked(): Promise<void> {
  expect(await openUserRequest('a', request())).toBe('open')
  await freeOpenedCall('a', request())
}
const announced = () => actor.inputs.announce.mock.calls.map(([{ type, request: { id }, outcome }]) => ({ type, id, outcome }))

/** The person's decision, as the actor hands it on, and its send. */
async function answer(decision: PersonAnswer) {
  const answered = await deliverUserAnswer({ agentSlug: 'a', requestId: 'call-1', outcome: decision.outcome, notice: answerNotice(request(), decision) })
  await backgroundSettled()
  return answered
}

describe('opening a request a person answers later', () => {
  it('saves its row, shows its card from the row, and frees the call with the waiting note', async () => {
    await asked()
    expect(await userRequestWaits.get('a', 'call-1')).toMatchObject({ waiter: { agentSlug: 'a', sessionId: 's1' }, request: { payload: { detached: true } } })
    expect(announced()).toEqual([{ type: 'created', id: 'call-1', outcome: undefined }])
    expect(freed()).toEqual([{ value: { pending: WAITING_NOTE } }])
  })

  it('says no row was saved when none could be saved or it closed between its save and its read, and frees nothing for the card, which blocks', async () => {
    vi.spyOn(userRequestWaits, 'open').mockRejectedValueOnce(new Error('database is locked'))
    expect(await openUserRequest('a', request())).toBeNull()
    vi.spyOn(testDb, 'select').mockReturnValueOnce({ from: () => ({ where: async () => [] }) } as never)
    expect(await openUserRequest('a', request())).toBeNull()

    await freeOpenedCall('a', blocking())
    expect(freed()).toEqual([])
  })

  it('asks the sweep to free the call when its row opened but the agent could not be told', async () => {
    actor.inputs.announce.mockRejectedValueOnce(new Error('actor unavailable'))
    expect(await openUserRequest('a', request())).toBe('open')
    expect(lookAgainSoon).toHaveBeenCalled()
  })

  it('keeps a row already open, with the answer on it', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'answered', value: 'x' })
    expect(await openUserRequest('a', request())).toBe('answered')
    expect((await userRequestWaits.get('a', 'call-1'))?.notice).toBeDefined()
  })

  it('attaches the session\'s stream before it frees the call', async () => {
    actor.sessions.live.mockResolvedValueOnce({ streamAttached: false })
    await freeOpenedCall('a', request())
    expect(actor.sessions.attach.mock.invocationCallOrder[0]).toBeLessThan(actor.container.fetch.mock.invocationCallOrder[0])
  })

  it('tries to free on a machine whose cached status reads stopped, and skips only one known stopped', async () => {
    actor.container.status.mockResolvedValueOnce({ status: 'stopped', port: 1 })
    await freeOpenedCall('a', request())
    expect(freed()).toEqual([{ value: { pending: WAITING_NOTE } }])

    actor.container.fetch.mockClear()
    actor.container.status.mockResolvedValueOnce({ status: 'stopped', port: 1 })
    actor.container.isDefinitelyStopped.mockResolvedValueOnce(true)
    await freeOpenedCall('a', request())
    expect(freed()).toEqual([])
    expect(lookAgainSoon).not.toHaveBeenCalled()
  })

  it('asks the sweep to free again when the agent could not be looked up or a free fails, and records nothing on the row', async () => {
    agentLookup.mockRejectedValueOnce(new Error('database is locked'))
    await freeOpenedCall('a', request()).catch(() => {})
    expect(lookAgainSoon).toHaveBeenCalled()

    lookAgainSoon.mockClear()
    expect(await openUserRequest('a', request())).toBe('open')
    const saved = await userRequestWaits.get('a', 'call-1')
    actor.container.fetch.mockRejectedValueOnce(new Error('connection reset'))
    await freeOpenedCall('a', request())
    await vi.waitFor(() => expect(lookAgainSoon).toHaveBeenCalled())
    expect(await userRequestWaits.get('a', 'call-1')).toEqual(saved)
  })
})

describe('sending an answer', () => {
  it('sends the answer as a message, never the secret\'s value, after freeing the call, and closes the row only once it is sent', async () => {
    await asked()
    actor.container.fetch.mockClear()
    actor.messages.deliver.mockImplementationOnce(async () => {
      expect(await userRequestWaits.get('a', 'call-1')).not.toBeNull()
      return { status: 'sent' }
    })
    expect(await answer({ outcome: 'answered', value: 'sk-live-123' })).toBe('answered')

    expect(actor.container.fetch.mock.invocationCallOrder[0]).toBeLessThan(actor.messages.deliver.mock.invocationCallOrder[0])
    const [sent] = actor.messages.deliver.mock.calls[0]
    expect(sent).toMatchObject({ sessionId: 's1', options: { shouldQuery: true }, cancelAwaiting: false })
    expect(sent.content).toMatch(/^\[SYSTEM\] The user answered your request for the secret API_KEY.*\nThe secret API_KEY is saved\./)
    expect(sent.content).not.toContain('sk-live-123')
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('sends one answer when two senders run at once: the one that finds the claim held tries again, and finds it sent', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new DeliveryError('unavailable', 'container down'))
    await answer({ outcome: 'answered', value: 'x' })
    let second: Promise<void> | undefined
    actor.messages.deliver.mockImplementationOnce(async () => {
      second = retryUserAnswers('a', 's1')
      await second
      return { status: 'sent' }
    })
    await retryUserAnswers('a', 's1')
    expect(contended).toHaveLength(1)
    await contended[0]()
    expect(actor.messages.deliver).toHaveBeenCalledTimes(2)
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('keeps the answer inside the retry window when the transcript cannot be read for a landed send', async () => {
    await asked()
    actor.messages.findLastEntry.mockRejectedValueOnce(new Error('transcript unreadable'))
    await answer({ outcome: 'answered', value: 'x' })
    expect(actor.messages.deliver).not.toHaveBeenCalled()
    expect((await userRequestWaits.get('a', 'call-1'))?.firstFailedAt).toEqual(expect.any(Number))
  })

  it('keeps the answer and tries again when its call could not be freed first, sending nothing', async () => {
    await asked()
    actor.container.fetch.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'answered', value: 'x' })
    expect(actor.messages.deliver).not.toHaveBeenCalled()
    // Kept, with its first failure: the retry window asks the sweep to look again.
    expect((await userRequestWaits.get('a', 'call-1'))?.firstFailedAt).toEqual(expect.any(Number))
  })

  it('keeps only the first of two decisions made at once: its card goes once, and the other finds it not open', async () => {
    await asked()
    actor.inputs.announce.mockClear()
    const decide = (outcome: 'answered' | 'declined') => deliverUserAnswer({ agentSlug: 'a', requestId: 'call-1', outcome, notice: outcome })
    expect((await Promise.all([decide('answered'), decide('declined')])).sort()).toEqual(['answered', 'not-open'])
    expect(announced()).toEqual([{ type: 'resolved', id: 'call-1', outcome: 'answered' }])
    await backgroundSettled()
    expect(actor.messages.deliver.mock.calls.map(([sent]) => sent.content)).toEqual(['answered'])
  })

  it('keeps an answered row when its call fails, and closes an unanswered one with its card', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'answered', value: 'x' })
    await closeUserRequestsOf('a', 's1', { dropped: ['call-1'] })
    expect((await userRequestWaits.get('a', 'call-1'))?.notice).toBeDefined()

    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    actor.inputs.announce.mockClear()
    await closeUserRequestsOf('a', 's1', { dropped: ['call-2'] })
    expect(await userRequestWaits.get('a', 'call-2')).toBeNull()
    expect(announced()).toEqual([{ type: 'resolved', id: 'call-2', outcome: 'cancelled' }])
  })

  it('does not send again a kept answer that landed', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'declined', reason: 'Not now' })
    const kept = await userRequestWaits.get('a', 'call-1')

    actor.messages.findLastEntry.mockResolvedValueOnce({ uuid: kept?.notice?.uuid })
    await retryUserAnswers('a', 's1')
    expect(actor.messages.deliver).toHaveBeenCalledOnce()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('sends nothing when the session is deleted while the call is freed', async () => {
    await asked()
    actor.container.fetch.mockImplementationOnce(async () => {
      await closeUserRequestsOf('a', 's1', { all: true })
      return new Response('{}')
    })
    await answer({ outcome: 'answered', value: 'x' })
    expect(actor.messages.deliver).not.toHaveBeenCalled()
  })

  it('keeps the row and its notice when a send may have landed or the retry window passed, and the retry sends that same message', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new DeliveryError('unknown', 'connection reset'))
    await answer({ outcome: 'declined', reason: 'Not now' })

    const kept = await userRequestWaits.get('a', 'call-1')
    expect(kept?.notice?.text).toContain('Their reason:\n> Not now')
    expect(kept?.firstFailedAt).toEqual(expect.any(Number))
    await sessionWaits.update(kept!.id, { ...kept!, firstFailedAt: 0 })
    actor.messages.deliver.mockRejectedValueOnce(new DeliveryError('unavailable', 'container down'))
    await retryUserAnswers('a', 's1')
    expect(await userRequestWaits.get('a', 'call-1')).not.toBeNull()

    await retryUserAnswers('a', 's1')
    expect(actor.messages.deliver.mock.calls[2][0]).toMatchObject({ content: kept?.notice?.text, uuid: kept?.notice?.uuid })
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('closes the row when the session refuses the answer, rather than send it again forever', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new DeliveryError('rejected', 'refused', { status: 400 }))
    await answer({ outcome: 'answered', value: 'x' })
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('sends again from a session read only an answer whose send failed, and by itself only one still inside the retry window; a read or a message still sends an older one', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new DeliveryError('unavailable', 'container down'))
    await answer({ outcome: 'answered', value: 'x' })
    const untried = await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    await sessionWaits.update(untried!.id, { ...untried!, notice: { text: 'answer', uuid: 'u2', outcome: 'answered' } })
    actor.messages.deliver.mockClear()

    await retryFailedAnswers(await userRequestWaits.heldBy('a', 's1'))
    expect(actor.messages.deliver).toHaveBeenCalledOnce()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
    expect(await userRequestWaits.get('a', 'call-2')).not.toBeNull()

    // Its first failure is past the window: only a read or a message sends it.
    const kept = await userRequestWaits.get('a', 'call-2')
    await sessionWaits.update(kept!.id, { ...kept!, firstFailedAt: 0 })
    actor.messages.deliver.mockClear()
    await retryUserAnswers()
    expect(actor.messages.deliver).not.toHaveBeenCalled()
    await retryUserAnswers('a', 's1')
    expect(actor.messages.deliver).toHaveBeenCalledOnce()
  })

  it('keeps the answer when the container cannot find the session, since a deleted session closes its rows itself', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new DeliveryError('session-gone', 'not found', { status: 404 }))
    await answer({ outcome: 'answered', value: 'x' })
    expect((await userRequestWaits.get('a', 'call-1'))?.notice).toBeDefined()
  })
})

describe('the sweep', () => {
  it('closes a row left beside a blocking card, and never frees that card\'s call', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    open.set('call-1', blocking())
    await retryUserAnswers()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
    expect(freed()).toEqual([])
    expect(open.get('call-1')).toBeDefined()
  })

  it('frees the call of an open row', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    await retryUserAnswers()
    expect(freed()).toEqual([{ value: { pending: WAITING_NOTE } }])
  })

  it('looks again when the agent\'s cards could not be read', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    actor.inputs.get.mockRejectedValueOnce(new Error('actor unavailable'))
    await retryUserAnswers()
    expect(lookAgainSoon).toHaveBeenCalled()
  })

  it('leaves an open row on a machine not known to run to a later look, without asking for one', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    actor.container.status.mockResolvedValueOnce({ status: 'stopped', port: 1 })
    const refused = vi.spyOn(actor.container, 'fetch').mockRejectedValue(new Error('connection refused'))
    try {
      await retryUserAnswers()
      expect(refused).not.toHaveBeenCalled()
    } finally {
      refused.mockRestore()
    }
    expect(lookAgainSoon).not.toHaveBeenCalled()
  })

  it('asks again when a free fails on a running machine only for a row still inside the retry window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(0)
      expect(await openUserRequest('a', request({ id: 'old' }))).toBe('open')
      vi.setSystemTime(WAKE_RETRY_WINDOW_MS + 1)
      expect(await openUserRequest('a', request())).toBe('open')
      // Each free fails: only the young row's failure asks.
      actor.container.fetch.mockRejectedValueOnce(new Error('connection reset')).mockRejectedValueOnce(new Error('connection reset'))
      await retryUserAnswers()
      await backgroundSettled()
    } finally {
      vi.useRealTimers()
    }
    expect(lookAgainSoon).toHaveBeenCalledOnce()
  })
})

describe('Stop and delete', () => {
  it('a delete closes every row of the session, answered or not, with no message, and the cards of unanswered ones go', async () => {
    await asked()
    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'answered', value: 'x' })
    actor.messages.deliver.mockClear()
    actor.inputs.announce.mockClear()

    await closeUserRequestsOf('a', 's1', { all: true })
    await backgroundSettled()
    expect(await userRequestWaits.heldBy('a', 's1')).toEqual([])
    expect(announced()).toEqual([{ type: 'resolved', id: 'call-2', outcome: 'cancelled' }])
    expect(actor.messages.deliver).not.toHaveBeenCalled()
  })

  it('a Stop tells the agent once of each request it closed unanswered, in the transcript alone, and leaves an answered one to be sent', async () => {
    await asked()
    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    const answered = await userRequestWaits.get('a', 'call-2')
    await sessionWaits.update(answered!.id, { ...answered!, notice: { text: 'answer', uuid: 'u2', outcome: 'answered' }, firstFailedAt: 0 })
    actor.inputs.announce.mockClear()

    const stop = () => closeUserRequestsOf('a', 's1', { requestIds: [], openedBefore: Date.now() + 1 })
    await stop()
    await backgroundSettled()
    await stop()
    await backgroundSettled()

    expect(announced()).toEqual([{ type: 'resolved', id: 'call-1', outcome: 'cancelled' }])
    expect(actor.messages.deliver.mock.calls.map(([sent]) => sent)).toEqual([
      expect.objectContaining({ sessionId: 's1', content: closedNotice(request()), options: { shouldQuery: false } }),
    ])
    expect(actor.container.start).not.toHaveBeenCalled()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
    expect((await userRequestWaits.get('a', 'call-2'))?.notice).toMatchObject({ text: 'answer', outcome: 'answered' })
  })

  it('a message in the session\'s chat closes its questions alone, telling the agent to read it, and leaves the rest open', async () => {
    await asked()
    const question = request({ id: 'call-q', kind: 'question', payload: { questions: [{ question: 'Which DB?' }], detached: true } })
    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: question })
    actor.inputs.announce.mockClear()

    await closeUserRequestsOf('a', 's1', { repliedInChat: true })
    await backgroundSettled()

    expect(announced()).toEqual([{ type: 'resolved', id: 'call-q', outcome: 'superseded' }])
    expect(actor.messages.deliver.mock.calls.map(([sent]) => sent)).toEqual([
      expect.objectContaining({ content: closedNotice(question, true), options: { shouldQuery: false } }),
    ])
    expect(await userRequestWaits.get('a', 'call-q')).toBeNull()
    expect((await userRequestWaits.get('a', 'call-1'))?.notice).toBeUndefined()
  })

  it('a Stop\'s notice waits on its row while the machine is not running, starting nothing, and a later send delivers it', async () => {
    await asked()
    actor.container.status.mockResolvedValue({ status: 'stopped', port: 1 })
    await closeUserRequestsOf('a', 's1', { requestIds: ['call-1'] })
    await backgroundSettled()
    expect(actor.messages.deliver).not.toHaveBeenCalled()
    expect(actor.container.start).not.toHaveBeenCalled()
    expect((await userRequestWaits.get('a', 'call-1'))?.notice?.outcome).toBe('closed')

    actor.container.status.mockResolvedValue({ status: 'running', port: 1 })
    await retryUserAnswers('a', 's1')
    expect(actor.messages.deliver).toHaveBeenCalledOnce()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('a Stop\'s notice kept on a stopped machine goes with the session\'s next read once the machine runs', async () => {
    await asked()
    actor.container.status.mockResolvedValue({ status: 'stopped', port: 1 })
    await closeUserRequestsOf('a', 's1', { requestIds: ['call-1'] })
    await backgroundSettled()
    actor.container.status.mockResolvedValue({ status: 'running', port: 1 })
    await retryFailedAnswers(await userRequestWaits.heldBy('a', 's1'))
    expect(actor.messages.deliver).toHaveBeenCalledOnce()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('keeps a row answered after the close of its failed call read it unanswered', async () => {
    await asked()
    const stale = await userRequestWaits.heldBy('a', 's1')
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'answered', value: 'x' })
    const read = vi.spyOn(userRequestWaits, 'heldBy').mockResolvedValueOnce(stale)
    try {
      await closeUserRequestsOf('a', 's1', { dropped: ['call-1'] })
    } finally {
      read.mockRestore()
    }
    expect((await userRequestWaits.get('a', 'call-1'))?.notice?.outcome).toBe('answered')
  })

  it('a Stop closes only the rows it noted or that were open before it, not one opened after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1000)
      await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'before' }) })
      vi.setSystemTime(2000)
      await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'noted' }) })
      await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'after' }) })
      await closeUserRequestsOf('a', 's1', { requestIds: ['noted'], openedBefore: 1500 })
      await backgroundSettled()
    } finally {
      vi.useRealTimers()
    }
    expect((await userRequestWaits.heldBy('a', 's1')).map((row) => row.request.id)).toEqual(['after'])
  })
})
