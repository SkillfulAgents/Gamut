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

import { recordSessionSpend, spendByWindow } from './agent-spend-service'
import { loadSessionUsageTotals } from './usage-service'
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
