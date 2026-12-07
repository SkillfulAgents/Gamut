import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import { judgeCallee, LOST_AFTER_MS, sessionWaits, settleOutcomeOf, type AgentSessionWaitData, type CalleeLook } from './session-waits'

let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const SINCE = 1_000_000
const NOW = SINCE + 10 * 60_000

const wait = (overrides: Partial<AgentSessionWaitData> = {}): AgentSessionWaitData => ({
  waiter: { agentSlug: 'a', sessionId: 's1' },
  on: { agentSlug: 'b', sessionId: 's9' },
  since: SINCE,
  createdCallee: true,
  cardsBefore: [],
  noted: [],
  ...overrides,
})

const idle = (overrides: Partial<CalleeLook> = {}): CalleeLook => ({ running: false, asks: [], lastActivityAt: NOW, waits: [], cards: [], ...overrides })

describe('what a waiter hears about its callee', () => {
  it('a pause while the callee\'s turn waits on a person, or for a call held on a card since the row opened, but not on a request it had open before the row', () => {
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ running: true, asks: ['old', 'new'] }), undefined, NOW)).toEqual({ kind: 'paused', causes: ['person'] })
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ running: true, asks: ['old'] }), undefined, NOW)).toEqual({ kind: 'running' })
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ cards: ['old', 'new'] }), 'completed', NOW)).toEqual({ kind: 'paused', causes: ['person'] })
    expect(judgeCallee(wait({ cardsBefore: ['old'] }), idle({ cards: ['old'] }), 'completed', NOW)).toEqual({ kind: 'finished', outcome: 'completed' })
  })

  it('a pause for a wake the callee set since the prompt, but not for one it held before, nor while it runs', () => {
    expect(judgeCallee(wait(), idle({ waits: [{ cause: 'wake', openedAt: SINCE + 1 }] }), 'completed', NOW)).toEqual({ kind: 'paused', causes: ['wake'] })
    expect(judgeCallee(wait(), idle({ waits: [{ cause: 'wake', openedAt: SINCE - 1 }] }), 'completed', NOW)).toEqual({ kind: 'finished', outcome: 'completed' })
    expect(judgeCallee(wait(), idle({ running: true, waits: [{ cause: 'wake', openedAt: SINCE + 1 }] }), 'completed', NOW)).toEqual({ kind: 'running' })
  })

  it('lost: idle with no settle heard, only once a minute has passed', () => {
    expect(judgeCallee(wait(), idle({ lastActivityAt: NOW - LOST_AFTER_MS + 1_000 }), undefined, NOW)).toEqual({ kind: 'running' })
    expect(judgeCallee(wait(), idle({ lastActivityAt: NOW - LOST_AFTER_MS - 1_000 }), undefined, NOW)).toEqual({ kind: 'finished', outcome: 'lost' })
  })
})

describe('the settle a session event reports', () => {
  it('a failed turn, a dead container, a finished or stopped turn, and not an idle that names no outcome', () => {
    expect(settleOutcomeOf({ type: 'session_error', terminalReason: 'max_turns' })).toBe('error')
    expect(settleOutcomeOf({ type: 'session_error', terminalReason: 'connection_lost' })).toBe('container died')
    expect(settleOutcomeOf({ type: 'session_idle', outcome: 'completed' })).toBe('completed')
    expect(settleOutcomeOf({ type: 'session_idle', outcome: 'cancelled' })).toBe('cancelled')
    expect(settleOutcomeOf({ type: 'session_idle' })).toBeUndefined()
  })
})

describe('the waits touching an agent', () => {
  let handle: TestDatabase
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
  })
  afterEach(async () => {
    await handle.close()
  })

  it('are the rows with its session at either end, not an agent whose slug starts the same', async () => {
    await sessionWaits.open(wait())
    await sessionWaits.open(wait({ waiter: { agentSlug: 'b', sessionId: 's9' }, on: { agentSlug: 'a', sessionId: 's2' } }))
    await sessionWaits.open(wait({ waiter: { agentSlug: 'ab', sessionId: 's3' }, on: { agentSlug: 'b', sessionId: 's8' } }))

    expect((await sessionWaits.touching('a')).map(({ waiter }) => waiter.agentSlug).sort()).toEqual(['a', 'b'])
  })
})
