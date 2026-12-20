// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import * as schema from '@shared/lib/db/schema'

let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))
const published = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: (event: Record<string, unknown>) => published.push(event) } }))

import {
  closeDashboardWork,
  dashboardWorkSeenThrough,
  deleteDashboardWorkBySessionIds,
  deleteDashboardWorkOfDashboard,
  listDashboardWork,
  markDashboardChange,
  markDashboardWorkSeen,
  recordDashboardComment,
} from './service'
import { DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS, type DashboardAnchor } from './schema'

const REF = { agentSlug: 'agent-a', dashboardSlug: 'revenue' }
const OTHER = { agentSlug: 'agent-a', dashboardSlug: 'other' }
const ANCHOR: DashboardAnchor = { selector: '#chart', fx: 0.25, fy: 0.5, route: '/', text: 'Weekly bookings' }
const OWNER = { userId: 'maya', canDecide: true }
const T0 = 1_800_000_000_000
let handle: TestDatabase

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  published.length = 0
})

afterEach(async () => {
  await handle.close()
})

/** A comment's place, for the session the comment started. */
const comment = (sessionId: string, ref = REF, now = T0) => recordDashboardComment({ ...ref, userId: 'maya', anchor: ANCHOR, sessionId, now })
/** What the dashboard lists. */
const listed = (ref = REF, now = T0) => listDashboardWork(ref, OWNER, now)
const statusOf = async (sessionId: string, ref = REF) => (await listed(ref)).find((row) => row.sessionId === sessionId)?.status

describe('a comment\'s place', () => {
  it('is at work at once, in the session the comment started', async () => {
    expect(await comment('session-c')).toBe(true)
    expect(await listed()).toMatchObject([{ kind: 'comment', status: 'approved', sessionId: 'session-c', anchor: ANCHOR, changed: null, createdAt: T0, closedAt: null }])
  })

  it('refuses an anchor that is not one', async () => {
    await expect(recordDashboardComment({ ...REF, userId: 'maya', sessionId: 'session-c', anchor: { ...ANCHOR, fx: 2 } })).rejects.toThrow()
  })

  it('keeps the first row when the same session is recorded twice', async () => {
    await comment('session-c')
    expect(await recordDashboardComment({ ...REF, userId: 'maya', anchor: { ...ANCHOR, selector: '#other' }, sessionId: 'session-c', now: T0 })).toBe(false)
    const rows = await listed()
    expect(rows).toHaveLength(1)
    expect(rows[0].anchor?.selector).toBe('#chart')
  })

  it('stays off another dashboard, and off another agent', async () => {
    await comment('session-c')
    expect(await listed(OTHER)).toEqual([])
    expect(await listed({ ...REF, agentSlug: 'agent-b' })).toEqual([])
  })
})

describe('the end of the work', () => {
  it('closes the row of the session whose turn ended, and no other', async () => {
    await comment('session-1')
    await comment('session-2')

    const closed = await closeDashboardWork('agent-a', { ended: 'session-1' }, T0 + 60_000)
    expect(closed).toMatchObject([{ dashboardSlug: 'revenue', sessionId: 'session-1' }])
    expect((await listed()).find((row) => row.sessionId === 'session-1')).toMatchObject({ status: 'done', closedAt: T0 + 60_000 })
    expect(await statusOf('session-2')).toBe('approved')
    // Ending again closes nothing more.
    expect(await closeDashboardWork('agent-a', { ended: 'session-1' })).toEqual([])
    // Another agent may have a session with the same id.
    expect(await closeDashboardWork('agent-b', { ended: 'session-2' })).toEqual([])
  })

  it('keeps active sessions past the D1 bind limit with a single list parameter', async () => {
    const stillActive = Array.from({ length: 500 }, (_, i) => `active-${i}`)
    for (const sessionId of ['ended', 'active-499']) await comment(sessionId)
    // Observe the executed statement, including the non-list parameters.
    const { session } = testDb as unknown as { session: { logger: { logQuery(sql: string, params: unknown[]): void } } }
    const queries = vi.spyOn(session.logger, 'logQuery')
    const closed = await closeDashboardWork(REF.agentSlug, { stillActive, dashboardSlug: REF.dashboardSlug })
    expect(closed.map(row => row.sessionId)).toEqual(['ended'])
    expect(queries.mock.calls).toHaveLength(1)
    expect(queries.mock.calls[0][1].length).toBeLessThanOrEqual(100)
  })

  it('on a read, closes work whose session is no longer active and leaves the rest', async () => {
    await comment('active')
    await comment('finished')
    await comment('elsewhere', OTHER)

    const closed = await closeDashboardWork('agent-a', { stillActive: ['active'], dashboardSlug: 'revenue' }, T0 + 1)
    expect(closed.map((row) => row.sessionId)).toEqual(['finished'])
    expect(await statusOf('elsewhere', OTHER)).toBe('approved')
    // With nothing active, every started piece of work on this dashboard is over.
    expect((await closeDashboardWork('agent-a', { stillActive: [], dashboardSlug: 'revenue' }, T0 + 2)).map((row) => row.sessionId)).toEqual(['active'])
    expect(await statusOf('elsewhere', OTHER)).toBe('approved')
  })

  it('leaves the dashboard 24 hours after it closed; work still going stays', async () => {
    await comment('done')
    await closeDashboardWork('agent-a', { ended: 'done' }, T0)
    await comment('going')

    const sessions = async (now: number) => (await listed(REF, now)).map((row) => row.sessionId).sort()
    expect(await sessions(T0 + DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS - 1)).toEqual(['done', 'going'])
    expect(await sessions(T0 + DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS)).toEqual(['going'])
    expect(await sessions(T0 + DASHBOARD_WORK_LISTED_AFTER_CLOSE_MS + 30 * 24 * 60 * 60 * 1000)).toEqual(['going'])
  })
})

describe('the agent\'s mark', () => {
  it('goes on the row of the session that made it', async () => {
    await comment('session-c')
    await markDashboardChange({ ...REF, sessionId: 'session-c', selector: '#chart', note: 'Each bar is now split by region.', now: T0 + 9 })
    const rows = await listed(REF, T0 + 9)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'comment', anchor: ANCHOR, changed: { selector: '#chart', note: 'Each bar is now split by region.', at: T0 + 9 } })
  })

  it('gives a session a row on each dashboard it marks, and the end of its turn closes them all', async () => {
    await comment('session-c')
    await markDashboardChange({ ...OTHER, sessionId: 'session-c', selector: '#x', note: 'on the second dashboard', now: T0 + 1 })
    // The comment's row stays where the comment was made, unmarked.
    expect(await listed(REF, T0 + 1)).toMatchObject([{ kind: 'comment', sessionId: 'session-c', changed: null }])
    expect(await listed(OTHER, T0 + 1)).toMatchObject([{ kind: 'mark', sessionId: 'session-c', changed: { note: 'on the second dashboard' } }])
    const closed = await closeDashboardWork('agent-a', { ended: 'session-c' }, T0 + 2)
    expect(closed.map((row) => row.dashboardSlug).sort()).toEqual(['other', 'revenue'])
  })

  it('makes a row for work that was not started from the dashboard, and the latest mark replaces the one before', async () => {
    await markDashboardChange({ ...REF, sessionId: 'chat', selector: '#a', note: 'first', now: T0 })
    await markDashboardChange({ ...REF, sessionId: 'chat', selector: '#b', note: 'second', now: T0 + 1 })
    const rows = await listed(REF, T0 + 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'mark', status: 'approved', anchor: null, sessionId: 'chat', changed: { selector: '#b', note: 'second' } })
  })

  it('reopens a row that an earlier turn closed, until this turn ends', async () => {
    await comment('session-c')
    await closeDashboardWork('agent-a', { ended: 'session-c' }, T0 + 1)
    await markDashboardChange({ ...REF, sessionId: 'session-c', selector: '#chart', note: 'again', now: T0 + 2 })
    expect((await listed(REF, T0 + 2))[0]).toMatchObject({ status: 'approved', closedAt: null, changed: { note: 'again' } })
  })
})

describe('deleting a dashboard', () => {
  it('removes everything pinned to it, tells whoever has it open, and leaves other dashboards alone', async () => {
    await comment('session-c')
    await markDashboardChange({ ...REF, sessionId: 'chat', selector: '#a', note: 'n', now: T0 })
    await markDashboardChange({ ...OTHER, sessionId: 'chat-2', selector: '#a', note: 'n', now: T0 })
    published.length = 0
    await deleteDashboardWorkOfDashboard(REF)
    expect(await listed()).toEqual([])
    expect(await listed(OTHER)).toHaveLength(1)
    expect(published).toEqual([{ type: 'dashboard_work_changed', agentSlug: 'agent-a', dashboardSlug: 'revenue' }])
  })
})

describe('what a person has been shown', () => {
  it('is kept per person and dashboard, only moves forward, and never passes now', async () => {
    expect(await dashboardWorkSeenThrough(REF, 'nora')).toBe(0)
    await markDashboardWorkSeen(REF, 'nora', T0 + 50, T0 + 100)
    expect(await dashboardWorkSeenThrough(REF, 'nora')).toBe(T0 + 50)
    // Another device reporting less does not take it back.
    await markDashboardWorkSeen(REF, 'nora', T0 + 10, T0 + 100)
    expect(await dashboardWorkSeenThrough(REF, 'nora')).toBe(T0 + 50)
    // A client cannot mark seen what has not ended yet.
    await markDashboardWorkSeen(REF, 'nora', T0 + 9_999_999, T0 + 100)
    expect(await dashboardWorkSeenThrough(REF, 'nora')).toBe(T0 + 100)
    expect(await dashboardWorkSeenThrough(REF, 'vic')).toBe(0)
    expect(await dashboardWorkSeenThrough(OTHER, 'nora')).toBe(0)
  })

  it('goes with its dashboard', async () => {
    await markDashboardWorkSeen(REF, 'nora', T0, T0)
    await deleteDashboardWorkOfDashboard(REF)
    expect(await dashboardWorkSeenThrough(REF, 'nora')).toBe(0)
  })
})

describe('deleting a session', () => {
  it('removes its row, tells its dashboard, and leaves other sessions and agents alone', async () => {
    await comment('gone')
    await comment('kept')
    await comment('gone', { agentSlug: 'agent-b', dashboardSlug: 'revenue' })

    await deleteDashboardWorkBySessionIds('agent-a', ['gone', 'never-existed'])
    expect((await listed()).map((row) => row.sessionId)).toEqual(['kept'])
    expect(await testDb.select().from(schema.dashboardWork).where(eq(schema.dashboardWork.agentSlug, 'agent-b')).all()).toHaveLength(1)
    expect(published).toEqual([{ type: 'dashboard_work_changed', agentSlug: 'agent-a', dashboardSlug: 'revenue' }])
  })
})
