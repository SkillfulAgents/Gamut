// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { pendingUserInputRequestSchema, type PendingUserInputRequest } from '@shared/lib/tools/requests/request-schema'

let testDb: AppDatabase
let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

// One agent `a` with session s1: its request store, machine and transcript.
const open = new Map<string, PendingUserInputRequest>()
const sessions = new Set<string>()
const actor = {
  slug: 'a',
  inputs: {
    get: vi.fn(async (id: string) => open.get(id) ?? null),
    recentResolution: vi.fn(async (_id: string): Promise<unknown> => undefined),
    closeDetached: vi.fn(async (id: string) => { if (open.get(id)?.payload.detached) open.delete(id) }),
    syncDetached: vi.fn(async (rows: Array<{ request: PendingUserInputRequest; answered: boolean }>) => {
      for (const { request, answered } of rows) if (!answered) open.set(request.id, request)
    }),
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
    metadata: vi.fn(async (sessionId: string) => (sessions.has(sessionId) ? { name: sessionId } : null)),
  },
  messages: {
    deliver: vi.fn(async (_request: { content: string; uuid: string }) => ({ status: 'sent' })),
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

import { WAITING_NOTE, answerNotice, type PersonAnswer } from '@shared/lib/tools/requests/answer-notice'
import { DeliveryError } from '@shared/lib/agent-actor/delivery-errors'
import { backgroundSettled } from '@shared/lib/background'
import { sessionWaits } from '@shared/lib/session-waits'
import { userRequestWaits } from '@shared/lib/session-waits/user-request-waits'
import { WAKE_RETRY_WINDOW_MS } from '@shared/lib/scheduler/agent-cron-schema'
import { closeRequestRow, closeUserRequestsOf, deliverUserAnswer, freeOpenedCall, loadUserRequests, openUserRequest, retryFailedAnswers, retryUserAnswers } from './user-requests'

const request = (fields: Record<string, unknown> = {}) => pendingUserInputRequestSchema.parse({
  id: 'call-1', kind: 'secret', scope: { sessionId: 's1' }, blocking: true, payload: { secretName: 'API_KEY', detached: true }, ...fields,
})
const blocking = () => request({ payload: { secretName: 'API_KEY' } })
const freed = () => actor.container.fetch.mock.calls.filter(([path]) => path === '/inputs/call-1/resolve').map(([, init]) => JSON.parse(String(init?.body)))

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  open.clear()
  sessions.clear()
  sessions.add('s1')
  contended.length = 0
  held.clear()
  agentGone = false
  vi.clearAllMocks()
})

afterEach(async () => {
  await handle.close()
})

/** The agent asked: the stream had the host open the row, registered the card detached, and the host freed the call. */
async function asked(): Promise<void> {
  expect(await openUserRequest('a', request())).toBe('open')
  open.set('call-1', request())
  await freeOpenedCall('a', request())
}

/** The person's decision, as the actor hands it on, and its send. */
async function answer(decision: PersonAnswer) {
  const answered = await deliverUserAnswer({ agentSlug: 'a', requestId: 'call-1', outcome: decision.outcome, notice: answerNotice(request(), decision) })
  await backgroundSettled()
  return answered
}

describe('opening a request a person answers later', () => {
  it('saves its row before the card, and frees the call with the waiting note once the card registered', async () => {
    await asked()
    expect(await userRequestWaits.get('a', 'call-1')).toMatchObject({ waiter: { agentSlug: 'a', sessionId: 's1' }, request: { payload: { detached: true } } })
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

  it('keeps an answered row when its call fails, and closes an unanswered one', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'answered', value: 'x' })
    await closeRequestRow('a', 'call-1')
    expect((await userRequestWaits.get('a', 'call-1'))?.notice).toBeDefined()

    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    await closeRequestRow('a', 'call-2')
    expect(await userRequestWaits.get('a', 'call-2')).toBeNull()
  })

  it('sends nothing when Stop closes the row while the call is freed', async () => {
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

  it('closes an unanswered row whose card already settled, and frees nothing', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    actor.inputs.recentResolution.mockResolvedValueOnce({ id: 'call-1', outcome: 'answered' })
    await retryUserAnswers()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
    expect(freed()).toEqual([])
  })

  it('registers a row its store does not hold, as a load does, then frees its call', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    await retryUserAnswers()
    expect(actor.inputs.syncDetached).toHaveBeenCalledWith([{ request: expect.objectContaining({ id: 'call-1' }), answered: false }])
    expect(open.get('call-1')?.payload.detached).toBe(true)
    expect(freed()).toEqual([{ value: { pending: WAITING_NOTE } }])
  })

  it('frees nothing, and drops the card, for a row Stop closed while the sweep registered it', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    actor.inputs.syncDetached.mockImplementationOnce(async (rows) => {
      await closeUserRequestsOf('a', 's1', { all: true })
      for (const { request: row } of rows) open.set(row.id, row)
    })
    await retryUserAnswers()
    expect(freed()).toEqual([])
    expect(open.get('call-1')).toBeUndefined()
  })

  it('looks again when its store could not take a row', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    actor.inputs.syncDetached.mockRejectedValueOnce(new Error('actor unavailable'))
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
      open.set('old', request({ id: 'old' }))
      open.set('call-1', request())
      // Each free fails: only the young row's failure asks.
      actor.container.fetch.mockRejectedValueOnce(new Error('connection reset')).mockRejectedValueOnce(new Error('connection reset'))
      await retryUserAnswers()
      await backgroundSettled()
    } finally {
      vi.useRealTimers()
    }
    expect(lookAgainSoon).toHaveBeenCalledOnce()
  })

  it('leaves a row whose open is still in flight to that open', async () => {
    expect(await openUserRequest('a', request())).toBe('open')
    // The actor's syncDetached skips a request its stream is opening.
    actor.inputs.syncDetached.mockImplementationOnce(async () => {})
    await retryUserAnswers()
    expect(freed()).toEqual([])
    expect(await userRequestWaits.get('a', 'call-1')).not.toBeNull()
  })

  it('loads again when a load failed', async () => {
    await asked()
    open.clear()
    actor.inputs.syncDetached.mockRejectedValueOnce(new Error('database is locked'))
    await loadUserRequests()
    expect([...open.keys()]).toEqual([])

    await retryUserAnswers()
    expect([...open.keys()]).toEqual(['call-1'])
  })
})

describe('a load', () => {
  it('puts back every row, answered or not, and asks the sweep to look', async () => {
    await asked()
    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'declined', reason: 'Not now' })
    open.clear()
    await loadUserRequests()

    expect(actor.inputs.syncDetached).toHaveBeenCalledWith(expect.arrayContaining([
      { request: expect.objectContaining({ id: 'call-1' }), answered: true },
      { request: expect.objectContaining({ id: 'call-2' }), answered: false },
    ]))
    expect(lookAgainSoon).toHaveBeenCalled()
  })

  it('closes a row whose session or agent is gone', async () => {
    await asked()
    sessions.clear()
    await loadUserRequests()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
    expect(actor.inputs.syncDetached).toHaveBeenCalledWith([])

    await asked()
    agentGone = true
    await loadUserRequests()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })

  it('loads the other agents when one agent\'s load fails', async () => {
    await asked()
    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'b', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    open.clear()
    actor.inputs.syncDetached.mockRejectedValueOnce(new Error('database is locked'))
    await loadUserRequests()
    expect(actor.inputs.syncDetached).toHaveBeenCalledTimes(2)
  })

  it('does not wait for the sweep to be scheduled', async () => {
    await asked()
    const sweep = Promise.withResolvers<void>()
    lookAgainSoon.mockReturnValueOnce(sweep.promise)
    await loadUserRequests()
    expect(lookAgainSoon).toHaveBeenCalled()
    sweep.resolve()
  })

  it('does not send again a kept answer that landed', async () => {
    await asked()
    actor.messages.deliver.mockRejectedValueOnce(new Error('connection reset'))
    await answer({ outcome: 'declined', reason: 'Not now' })
    const kept = await userRequestWaits.get('a', 'call-1')
    await loadUserRequests()

    actor.messages.findLastEntry.mockResolvedValueOnce({ uuid: kept?.notice?.uuid })
    await retryUserAnswers('a', 's1')
    expect(actor.messages.deliver).toHaveBeenCalledOnce()
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
  })
})

describe('Stop and delete', () => {
  it('close the session\'s rows and cards, all or only the ones named, with no message, and answer what closed, labelled as the agent asked', async () => {
    await asked()
    await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'call-2' }) })
    expect(await closeUserRequestsOf('a', 's1', { requestIds: ['call-2'] })).toEqual([{ id: 'call-2', label: 'request for the secret API_KEY' }])
    expect(await userRequestWaits.get('a', 'call-1')).not.toBeNull()
    expect(await userRequestWaits.get('a', 'call-2')).toBeNull()

    expect(await closeUserRequestsOf('a', 's1', { all: true })).toEqual([{ id: 'call-1', label: 'request for the secret API_KEY' }])
    expect(await userRequestWaits.get('a', 'call-1')).toBeNull()
    expect(actor.inputs.closeDetached).toHaveBeenCalledWith('call-1', 'cancelled')
    expect(actor.messages.deliver).not.toHaveBeenCalled()
    expect(await closeUserRequestsOf('a', 's1', { all: true })).toEqual([])
  })

  it('close only the rows a Stop noted or that were open before it, not one opened after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1000)
      await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'before' }) })
      vi.setSystemTime(2000)
      await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'noted' }) })
      await userRequestWaits.open({ waiter: { type: 'session', agentSlug: 'a', sessionId: 's1' }, request: request({ id: 'after' }) })
      await closeUserRequestsOf('a', 's1', { requestIds: ['noted'], openedBefore: 1500 })
    } finally {
      vi.useRealTimers()
    }
    expect((await userRequestWaits.heldBy('a', 's1')).map((row) => row.request.id)).toEqual(['after'])
  })
})
