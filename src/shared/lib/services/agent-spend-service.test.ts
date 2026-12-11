// @libsql-must-pass
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as path from 'path'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { agentSpend } from '../db/schema'
import type { AppDatabase } from '../db/drivers/types'
import { createTestDatabase, type TestDatabase } from '../db/testing/create-test-database'
import type { SessionStore } from '../agent-actor/session-store'
import { LocalFileOps } from '../agent-actor/local-file-ops'
import { stopForcingWorkspaceFilesAfterEachTest } from '../workspace-confinement/testing'
import { seedAgents } from '../db/testing/seed-agents'

let testDb: AppDatabase
let handle: TestDatabase

vi.mock('../db', () => ({ get db() { return testDb } }))
vi.mock('../notifications/global-feed', () => ({ globalFeed: { publish: vi.fn() } }))
vi.mock('../config/settings', () => ({ getSettings: () => ({}), getModelCatalogSettings: () => ({}) }))
const getAgent = vi.hoisted(() => vi.fn(async (slug: string) => ({ slug, name: 'Sales Ops' })))
vi.mock('../agent-actor/agent-catalog', () => ({ agents: { get: getAgent } }))

import { assertWithinBudget, recordSessionSpend, recordSessionSpendAround, spendByWindow } from './agent-spend-service'
import { loadSessionUsageTotals } from './usage-service'
import { spendLimitRefusal } from '../agent-runtime-errors/agent-spend-limit/agent-spend-limit-error'
import { globalFeed } from '../notifications/global-feed'

stopForcingWorkspaceFilesAfterEachTest()

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 10)

let workspace: string
let requests = 0

const store = { slug: 'sales' } as SessionStore
/** One model request, as the CLI writes it to the transcript. */
function request(sessionId: string, inputTokens: number, model = 'claude-sonnet-4-6', file = `transcripts/${sessionId}.jsonl`) {
  requests += 1
  const usage = { input_tokens: inputTokens, output_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  const entry = { type: 'assistant', timestamp: new Date(NOW).toISOString(), requestId: `req_${requests}`, message: { model, id: `msg_${requests}`, type: 'message', role: 'assistant', content: [], usage } }
  mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true })
  appendFileSync(path.join(workspace, file), `${JSON.stringify(entry)}\n`)
}
const menuUsage = (sessionId: string) =>
  loadSessionUsageTotals({ files: new LocalFileOps(() => workspace), transcript: `transcripts/${sessionId}.jsonl` })
const menuCost = async (sessionId: string) => (await menuUsage(sessionId)).totalCost
const costs = async () => (await testDb.select().from(agentSpend).orderBy(agentSpend.endedAt)).map((row) => row.estimatedCostUsd)
const ledgerSum = async () => (await costs()).reduce((sum, cost) => sum + cost, 0)

describe('recordSessionSpend', () => {
  beforeEach(async () => {
    vi.mocked(globalFeed.publish).mockClear()
    workspace = mkdtempSync(path.join(tmpdir(), 'agent-spend-'))
    handle = await createTestDatabase()
    testDb = handle.db
    await seedAgents(testDb, 'sales')
  })
  afterEach(async () => {
    await handle.close()
    rmSync(workspace, { recursive: true, force: true })
  })

  /** The session's cost read the way live-session reads it, at a turn's start or end. */
  const record = (sessionId: string, at: number, read = () => menuUsage(sessionId)) => recordSessionSpend(store, sessionId, read, () => at)

  it('adds up to the cost the session menu shows, subagents and other models included', async () => {
    await record('s1', NOW)
    request('s1', 10_000)
    await record('s1', NOW + 1)
    await record('s1', NOW + 2)
    request('s1', 50_000)
    request('s1', 2_000, 'claude-haiku-4-5', 'transcripts/s1/subagents/agent-a1.jsonl')
    request('s1', 300_000, 'gpt-5.5')
    await record('s1', NOW + 3)
    expect(await costs()).toHaveLength(3)
    expect(await ledgerSum()).toBeCloseTo(await menuCost('s1'), 9)
    expect(globalFeed.publish).toHaveBeenCalledTimes(2)
  })

  it('takes history the session already had as its baseline: an upgrade, a fork, or an import', async () => {
    request('old', 100_000)
    await record('old', NOW)
    expect(globalFeed.publish).not.toHaveBeenCalled()
    const history = await menuCost('old')
    request('old', 10_000)
    await record('old', NOW + 1)
    expect(await costs()).toEqual([0, expect.any(Number)])
    expect(await ledgerSum()).toBeCloseTo((await menuCost('old')) - history, 9)
  })

  it('keeps spend when a message is removed between turns, charges the next turn in full, and skips short reads', async () => {
    await record('s1', NOW)
    request('s1', 10_000)
    request('s1', 20_000)
    await record('s1', NOW + 1)
    const spent = await menuCost('s1')
    const transcript = path.join(workspace, 'transcripts/s1.jsonl')
    writeFileSync(transcript, readFileSync(transcript, 'utf8').split('\n')[0] + '\n')
    const afterRemoval = await menuCost('s1')
    await record('s1', NOW + 2, async () => ({ ...(await menuUsage('s1')), totalCost: 0.001, usageIncomplete: true }))
    await record('s1', NOW + 3)
    request('s1', 20_000)
    await record('s1', NOW + 4)
    expect(await ledgerSum()).toBeCloseTo(spent + (await menuCost('s1')) - afterRemoval, 9)
  })

  it('charges the next turn in full after the only reply is removed', async () => {
    await record('s1', NOW)
    request('s1', 10_000)
    await record('s1', NOW + 1)
    writeFileSync(path.join(workspace, 'transcripts/s1.jsonl'), '')
    await record('s1', NOW + 2)
    request('s1', 10_000)
    await record('s1', NOW + 3)
    expect(await ledgerSum()).toBeCloseTo(2 * (await menuCost('s1')), 9)
  })

  it('measures from the latest row even when the clock stepped back', async () => {
    await record('s1', NOW)
    request('s1', 10_000)
    await record('s1', NOW + 5)
    writeFileSync(path.join(workspace, 'transcripts/s1.jsonl'), '')
    await record('s1', NOW + 2)
    request('s1', 10_000)
    await record('s1', NOW + 3)
    expect(await ledgerSum()).toBeCloseTo(2 * (await menuCost('s1')), 9)
  })

  it('counts a removal mid-turn exactly: unread spend before it stays, spend after it counts', async () => {
    await record('s1', NOW)
    request('s1', 10_000)
    const beforeRemoval = await menuCost('s1')
    await recordSessionSpendAround(store, 's1', () => menuUsage('s1'), async () => writeFileSync(path.join(workspace, 'transcripts/s1.jsonl'), ''), () => NOW + 1)
    request('s1', 20_000)
    await record('s1', NOW + 2)
    expect(await ledgerSum()).toBeCloseTo(beforeRemoval + (await menuCost('s1')), 9)
  })

  it('writes one session in order, and a failed read does not stop the next', async () => {
    const beforeTurn = await menuUsage('s1')
    let release: (() => void) | undefined
    const slow = record('s1', NOW, () => new Promise((resolve) => { release = () => resolve(beforeTurn) }))
    request('s1', 10_000)
    const failed = record('s1', NOW + 1, () => Promise.reject(new Error('read failed')))
    const next = record('s1', NOW + 2)
    await vi.waitFor(() => expect(release).toBeDefined())
    release!()
    await slow
    await expect(failed).rejects.toThrow('read failed')
    await next
    expect(await costs()).toEqual([0, expect.any(Number)])
    expect(await ledgerSum()).toBeCloseTo(await menuCost('s1'), 9)
  })

  it('sums rolling windows and prunes old rows except each session\'s baseline', async () => {
    const row = (id: string, sessionId: string, ago: number, estimatedCostUsd: number) =>
      ({ id, agentSlug: 'sales', sessionId, endedAt: new Date(NOW - ago), estimatedCostUsd, sessionEstimatedCostUsd: 0 })
    await testDb.insert(agentSpend).values([
      row('a', 's1', 40 * DAY, 100), row('b', 's1', 35 * DAY, 100), row('c', 's2', 10 * DAY, 3),
      row('d', 's2', 3 * DAY, 2), row('e', 's2', DAY / 2, 1),
    ])
    expect(await spendByWindow('sales', NOW)).toEqual({ day: 1, week: 3, '30d': 6 })

    await record('s3', NOW + 2 * 3_600_000)
    request('s3', 4_000)
    await record('s3', NOW + 2 * 3_600_000)
    const ids = (await testDb.select({ id: agentSpend.id }).from(agentSpend)).map((r) => r.id)
    expect(ids).toEqual(expect.arrayContaining(['b', 'c', 'd', 'e']))
    expect(ids).not.toContain('a')
  })
})

describe('assertWithinBudget', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    await seedAgents(testDb, 'sales')
    // Spent in the last day $5, in the last 7 days $8, in the last 30 days $20.
    await testDb.insert(agentSpend).values([
      { id: 'a', agentSlug: 'sales', sessionId: 's1', endedAt: new Date(NOW - 20 * DAY), estimatedCostUsd: 12, sessionEstimatedCostUsd: 0 },
      { id: 'b', agentSlug: 'sales', sessionId: 's1', endedAt: new Date(NOW - 3 * DAY), estimatedCostUsd: 3, sessionEstimatedCostUsd: 0 },
      { id: 'c', agentSlug: 'sales', sessionId: 's1', endedAt: new Date(NOW - 1000), estimatedCostUsd: 5, sessionEstimatedCostUsd: 0 },
    ])
  })
  afterEach(async () => {
    await handle.close()
  })
  const check = (limits: Record<string, number>) => assertWithinBudget({ agentBudgetLimits: { sales: limits } }, 'sales', NOW)

  it.each([
    ['day', 5, 'Sales Ops reached its $5/day budget. It can run again once its spend over the last day drops below $5, or an owner or admin raises the limit.'],
    ['week', 7.5, 'Sales Ops reached its $7.50/week budget. It can run again once its spend over the last 7 days drops below $7.50, or an owner or admin raises the limit.'],
    ['30d', 20, 'Sales Ops reached its $20/30d budget. It can run again once its spend over the last 30 days drops below $20, or an owner or admin raises the limit.'],
  ])('refuses a new turn at or over the %s limit, with the sentence the card shows', async (window, limit, sentence) => {
    const error = await check({ [window]: limit }).catch((e: unknown) => e)
    expect(error).toMatchObject({ name: 'MessageNotAcceptedError', reason: 'rejected', message: sentence })
    expect(spendLimitRefusal(error)?.message).toBe(sentence)
  })

  it('lets a turn through under every limit, and when the agent has none', async () => {
    await expect(check({ day: 5.01, week: 9, '30d': 21 })).resolves.toBeUndefined()
    await expect(assertWithinBudget({ agentBudgetLimits: { other: { day: 1 } } }, 'sales')).resolves.toBeUndefined()
    await expect(assertWithinBudget({}, 'sales')).resolves.toBeUndefined()
  })

  it('names the longest window reached, which takes longest to clear', async () => {
    await expect(check({ day: 1, '30d': 10 })).rejects.toThrow('$10/30d')
  })

  it('still refuses, by slug, when the agent\'s name cannot be read', async () => {
    getAgent.mockRejectedValueOnce(new Error('registry not ready'))
    await expect(check({ day: 5 })).rejects.toMatchObject({ reason: 'rejected', message: expect.stringMatching(/^sales reached its \$5\/day budget/) })
  })

  it('refuses as unavailable when the spend read fails, never letting the turn through', async () => {
    vi.spyOn(testDb, 'select').mockImplementationOnce(() => { throw new Error('database is locked') })
    await expect(check({ day: 100 })).rejects.toMatchObject({ reason: 'unavailable', message: 'database is locked' })
  })
})
