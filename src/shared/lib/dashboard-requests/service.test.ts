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
  approveDashboardRequest,
  attachSessionToApprovedRequest,
  closeDashboardWork,
  declineDashboardRequest,
  deleteDashboardRequestsBySessionIds,
  getDashboardRequest,
  listDashboardRequests,
  markDashboardChange,
  raiseDashboardRequest,
  recordDashboardComment,
  returnApprovedRequestToPending,
  returnStalledApprovalsToPending,
  withdrawDashboardRequest,
} from './service'
import { DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS, DASHBOARD_REQUEST_VISIBLE_AFTER_CLOSE_MS, DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON, type DashboardRequestAnchor } from './schema'

const REF = { agentSlug: 'agent-a', dashboardSlug: 'revenue' }
const ANCHOR: DashboardRequestAnchor = { selector: '#chart', fx: 0.25, fy: 0.5, route: '/', tag: 'div#chart', text: 'Weekly bookings' }
const OWNER = { userId: 'maya', canDecide: true }
const NORA = { userId: 'nora', canDecide: false }
const VIC = { userId: 'vic', canDecide: false }
const T0 = 1_800_000_000_000
let handle: TestDatabase

beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  published.length = 0
  for (const id of ['maya', 'nora', 'vic']) {
    await testDb.insert(schema.user).values({ id, name: id.toUpperCase(), email: `${id}@example.test`, emailVerified: true }).run()
  }
})

afterEach(async () => {
  await handle.close()
})

async function raise(body = 'Split each bar by region', requesterUserId = 'nora', now = T0): Promise<string> {
  const id = await raiseDashboardRequest({ ...REF, requesterUserId, anchor: ANCHOR, body, now })
  if (!id) throw new Error('the request was refused: the person is at the limit of waiting requests')
  return id
}
const statusOf = async (id: string) => (await getDashboardRequest(REF, id))?.status

describe('raising and reading', () => {
  it('stores a request as pending, with who asked and where', async () => {
    const id = await raise()
    const [view] = await listDashboardRequests(REF, VIC, T0)
    expect(view).toMatchObject({
      id, kind: 'request', status: 'pending', body: 'Split each bar by region', anchor: ANCHOR,
      mine: false, sessionId: null, changed: null, decidedBy: null, createdAt: T0, closedAt: null,
    })
    expect(view.requester).toMatchObject({ id: 'nora', name: 'NORA' })
    expect((await listDashboardRequests(REF, NORA, T0))[0].mine).toBe(true)
  })

  it('refuses an anchor that is not one', async () => {
    await expect(raiseDashboardRequest({ ...REF, requesterUserId: 'nora', body: 'x', anchor: { ...ANCHOR, fx: 2 } })).rejects.toThrow()
  })

  it('keeps one dashboard\'s requests off another, and one agent\'s off another', async () => {
    await raise()
    expect(await listDashboardRequests({ ...REF, dashboardSlug: 'other' }, OWNER, T0)).toEqual([])
    expect(await listDashboardRequests({ ...REF, agentSlug: 'agent-b' }, OWNER, T0)).toEqual([])
  })
})

describe('the limit on waiting requests', () => {
  const raiseOn = (dashboardSlug: string, requesterUserId = 'nora', agentSlug = REF.agentSlug) =>
    raiseDashboardRequest({ agentSlug, dashboardSlug, requesterUserId, anchor: ANCHOR, body: 'x' })

  it('refuses one person\'s next request once they have the limit waiting across the agent\'s dashboards, and stores nothing', async () => {
    for (let i = 0; i < DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON; i++) expect(await raiseOn(i % 2 ? 'revenue' : 'costs')).not.toBeNull()
    expect(await raiseOn('revenue')).toBeNull()
    expect(await raiseOn('pipeline')).toBeNull()
    const rows = await testDb.select().from(schema.dashboardRequests).all()
    expect(rows).toHaveLength(DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON)
  })

  it('counts each person and each agent on their own', async () => {
    for (let i = 0; i < DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON; i++) await raise()
    expect(await raiseOn('revenue', 'vic')).not.toBeNull()
    expect(await raiseOn('revenue', 'nora', 'agent-b')).not.toBeNull()
  })

  it('counts only requests that still wait: a decided or withdrawn one makes room', async () => {
    const ids: string[] = []
    for (let i = 0; i < DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON; i++) ids.push(await raise())
    await approveDashboardRequest(REF, ids[0], 'maya')
    expect(await raiseOn('revenue')).not.toBeNull()
    expect(await raiseOn('revenue')).toBeNull()
    await declineDashboardRequest(REF, ids[1], 'maya', undefined)
    await withdrawDashboardRequest(REF, ids[2], 'nora')
    expect(await raiseOn('revenue')).not.toBeNull()
    expect(await raiseOn('revenue')).not.toBeNull()
    expect(await raiseOn('revenue')).toBeNull()
  })

  it('lets through only as many as the limit leaves when several are sent at once', async () => {
    for (let i = 0; i < DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON - 1; i++) await raise()
    const results = await Promise.all([raiseOn('revenue'), raiseOn('revenue'), raiseOn('revenue')])
    expect(results.filter((id) => id !== null)).toHaveLength(1)
  })
})

describe('deciding', () => {
  it('lets exactly one of two approvals at once win', async () => {
    const id = await raise()
    const won = await Promise.all([approveDashboardRequest(REF, id, 'maya', T0), approveDashboardRequest(REF, id, 'admin', T0)])
    expect(won.filter(Boolean)).toHaveLength(1)
    expect(await statusOf(id)).toBe('approved')
  })

  it('gives an approved request its session, and a decline none', async () => {
    const id = await raise()
    expect(await approveDashboardRequest(REF, id, 'maya', T0 + 5)).toBe(true)
    await attachSessionToApprovedRequest(REF, id, 'session-1')
    expect((await listDashboardRequests(REF, NORA, T0 + 5))[0]).toMatchObject({ status: 'approved', sessionId: 'session-1', decidedBy: { id: 'maya' } })
    // Decided once: neither a decline nor a withdrawal changes it now.
    expect(await declineDashboardRequest(REF, id, 'maya', 'no', T0 + 6)).toBe(false)
    expect(await withdrawDashboardRequest(REF, id, 'nora', T0 + 6)).toBe(false)
    expect(await statusOf(id)).toBe('approved')
  })

  it('declines with and without a reason, and closes the request', async () => {
    const withReason = await raise('one')
    const without = await raise('two')
    expect(await declineDashboardRequest(REF, withReason, 'maya', 'Regions are on the next page', T0 + 1)).toBe(true)
    expect(await declineDashboardRequest(REF, without, 'maya', undefined, T0 + 1)).toBe(true)
    expect(await getDashboardRequest(REF, withReason)).toMatchObject({ status: 'declined', declineReason: 'Regions are on the next page', decidedByUserId: 'maya' })
    expect(await getDashboardRequest(REF, without)).toMatchObject({ status: 'declined', declineReason: null })
    expect((await getDashboardRequest(REF, without))?.closedAt?.getTime()).toBe(T0 + 1)
    expect(await approveDashboardRequest(REF, without, 'maya')).toBe(false)
  })

  it('shows a declined request to its requester and to whoever can decide, and to no other Viewer', async () => {
    const id = await raise()
    await declineDashboardRequest(REF, id, 'maya', 'Not now', T0)
    expect((await listDashboardRequests(REF, NORA, T0)).map((r) => r.id)).toEqual([id])
    expect((await listDashboardRequests(REF, OWNER, T0))[0]).toMatchObject({ status: 'declined', declineReason: 'Not now' })
    expect(await listDashboardRequests(REF, VIC, T0)).toEqual([])
  })

  it('lets only the requester withdraw, and only while it waits; a withdrawn request is gone for everyone', async () => {
    const id = await raise()
    expect(await withdrawDashboardRequest(REF, id, 'vic', T0)).toBe(false)
    expect(await withdrawDashboardRequest(REF, id, 'maya', T0)).toBe(false)
    expect(await statusOf(id)).toBe('pending')
    expect(await withdrawDashboardRequest(REF, id, 'nora', T0)).toBe(true)
    for (const viewer of [NORA, OWNER, VIC]) expect(await listDashboardRequests(REF, viewer, T0)).toEqual([])
    expect(await approveDashboardRequest(REF, id, 'maya')).toBe(false)
  })

  it('does not decide a request named through another dashboard, or a comment', async () => {
    const id = await raise()
    expect(await approveDashboardRequest({ ...REF, dashboardSlug: 'other' }, id, 'maya')).toBe(false)
    expect(await approveDashboardRequest({ ...REF, agentSlug: 'agent-b' }, id, 'maya')).toBe(false)
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'session-c', now: T0 })
    const comment = (await listDashboardRequests(REF, OWNER, T0)).find((r) => r.kind === 'comment')!
    expect(await declineDashboardRequest(REF, comment.id, 'maya', undefined)).toBe(false)
    expect(await withdrawDashboardRequest(REF, comment.id, 'maya')).toBe(false)
  })

  it('returns an approval whose session never started to pending, and leaves one with a session alone', async () => {
    const failed = await raise('one')
    const started = await raise('two')
    await approveDashboardRequest(REF, failed, 'maya')
    await approveDashboardRequest(REF, started, 'maya')
    await attachSessionToApprovedRequest(REF, started, 'session-2')
    await returnApprovedRequestToPending(REF, failed)
    await returnApprovedRequestToPending(REF, started)
    expect(await getDashboardRequest(REF, failed)).toMatchObject({ status: 'pending', decidedByUserId: null, decidedAt: null })
    expect(await statusOf(started)).toBe('approved')
    expect(await approveDashboardRequest(REF, failed, 'maya')).toBe(true)
  })
})

describe('an approval cut off before its session existed', () => {
  it('waits again once the grace has passed, and can then be approved, declined or withdrawn', async () => {
    const id = await raise()
    await approveDashboardRequest(REF, id, 'maya', T0)
    expect(await returnStalledApprovalsToPending(REF, T0 + DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS)).toBe(false)
    expect(await statusOf(id)).toBe('approved')
    expect(await returnStalledApprovalsToPending(REF, T0 + DASHBOARD_REQUEST_APPROVAL_START_GRACE_MS + 1)).toBe(true)
    expect(await getDashboardRequest(REF, id)).toMatchObject({ status: 'pending', decidedByUserId: null, decidedAt: null })
    expect(await withdrawDashboardRequest(REF, id, 'nora')).toBe(true)
  })

  it('leaves alone an approval that has its session, however old, and one on another dashboard', async () => {
    const working = await raise()
    await approveDashboardRequest(REF, working, 'maya', T0)
    await attachSessionToApprovedRequest(REF, working, 'session-1')
    const elsewhere = await raiseDashboardRequest({ agentSlug: REF.agentSlug, dashboardSlug: 'costs', requesterUserId: 'nora', anchor: ANCHOR, body: 'x' })
    await approveDashboardRequest({ ...REF, dashboardSlug: 'costs' }, elsewhere!, 'maya', T0)
    expect(await returnStalledApprovalsToPending(REF, T0 + 24 * 60 * 60 * 1000)).toBe(false)
    expect(await statusOf(working)).toBe('approved')
  })
})

describe('a comment', () => {
  it('is at work at once, in the session it started, and stores none of its words', async () => {
    expect(await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'session-c', now: T0 })).toBe(true)
    expect((await listDashboardRequests(REF, VIC, T0))[0]).toMatchObject({ kind: 'comment', status: 'approved', sessionId: 'session-c', body: '', anchor: ANCHOR })
  })

  it('keeps the first row when the same session is recorded twice', async () => {
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'session-c', now: T0 })
    expect(await recordDashboardComment({ ...REF, userId: 'maya', anchor: { ...ANCHOR, selector: '#other' }, sessionId: 'session-c', now: T0 })).toBe(false)
    const rows = await listDashboardRequests(REF, OWNER, T0)
    expect(rows).toHaveLength(1)
    expect(rows[0].anchor?.selector).toBe('#chart')
  })
})

describe('the end of the work', () => {
  it('closes the row of the session whose turn ended, and no other', async () => {
    const id = await raise()
    await approveDashboardRequest(REF, id, 'maya', T0)
    await attachSessionToApprovedRequest(REF, id, 'session-1')
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'session-2', now: T0 })

    const closed = await closeDashboardWork('agent-a', { ended: 'session-1' }, T0 + 60_000)
    expect(closed).toEqual([{ id, dashboardSlug: 'revenue', kind: 'request', requesterUserId: 'nora', sessionId: 'session-1', marked: false }])
    expect(await getDashboardRequest(REF, id)).toMatchObject({ status: 'done' })
    expect((await getDashboardRequest(REF, id))?.closedAt?.getTime()).toBe(T0 + 60_000)
    expect((await listDashboardRequests(REF, OWNER, T0)).find((r) => r.sessionId === 'session-2')?.status).toBe('approved')
    // Ending again closes nothing more.
    expect(await closeDashboardWork('agent-a', { ended: 'session-1' })).toEqual([])
    // Another agent may have a session with the same id.
    expect(await closeDashboardWork('agent-b', { ended: 'session-2' })).toEqual([])
  })

  it('says whether the agent marked a change on the work that closed', async () => {
    const id = await raise()
    await approveDashboardRequest(REF, id, 'maya', T0)
    await attachSessionToApprovedRequest(REF, id, 'session-1')
    await markDashboardChange({ ...REF, sessionId: 'session-1', selector: '#chart', note: 'Split by region.', now: T0 + 1 })
    expect(await closeDashboardWork('agent-a', { ended: 'session-1' }, T0 + 2)).toMatchObject([{ id, marked: true }])
  })

  it('withdraws what a former member still had waiting on the agent, and nothing else', async () => {
    const waiting = await raise('still waiting')
    const approved = await raise('already approved')
    await approveDashboardRequest(REF, approved, 'maya', T0)
    const { withdrawRequestsOfFormerMember } = await import('./service')
    await withdrawRequestsOfFormerMember('agent-b', 'nora', T0 + 1)
    await withdrawRequestsOfFormerMember('agent-a', 'someone-else', T0 + 1)
    expect(await statusOf(waiting)).toBe('pending')
    await withdrawRequestsOfFormerMember('agent-a', 'nora', T0 + 1)
    expect(await statusOf(waiting)).toBe('withdrawn')
    expect(await statusOf(approved)).toBe('approved')
  })

  it('keeps active sessions past the D1 bind limit with a single list parameter', async () => {
    const stillActive = Array.from({ length: 500 }, (_, i) => `active-${i}`)
    for (const sessionId of ['ended', 'active-499']) {
      await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId, now: T0 })
    }
    // Observe the executed statement, including the non-list parameters.
    const { session } = testDb as unknown as { session: { logger: { logQuery(sql: string, params: unknown[]): void } } }
    const queries = vi.spyOn(session.logger, 'logQuery')
    const closed = await closeDashboardWork(REF.agentSlug, { stillActive, dashboardSlug: REF.dashboardSlug })
    expect(closed.map(row => row.sessionId)).toEqual(['ended'])
    expect(queries.mock.calls).toHaveLength(1)
    expect(queries.mock.calls[0][1].length).toBeLessThanOrEqual(100)
  })

  it('on a read, closes work whose session is no longer active and leaves the rest', async () => {
    const waitingForSession = await raise('approved, session still starting')
    await approveDashboardRequest(REF, waitingForSession, 'maya', T0)
    const pending = await raise('still waiting')
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'active', now: T0 })
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'finished', now: T0 })
    await recordDashboardComment({ agentSlug: 'agent-a', dashboardSlug: 'other', userId: 'maya', anchor: ANCHOR, sessionId: 'elsewhere', now: T0 })

    const closed = await closeDashboardWork('agent-a', { stillActive: ['active'], dashboardSlug: 'revenue' }, T0 + 1)
    expect(closed.map((row) => row.sessionId)).toEqual(['finished'])
    expect(await statusOf(waitingForSession)).toBe('approved')
    expect(await statusOf(pending)).toBe('pending')
    // With nothing active, every started piece of work on this dashboard is over.
    expect((await closeDashboardWork('agent-a', { stillActive: [], dashboardSlug: 'revenue' }, T0 + 2)).map((row) => row.sessionId)).toEqual(['active'])
    expect(await statusOf(waitingForSession)).toBe('approved')
  })

  it('leaves the dashboard 24 hours after it closed; an open request stays', async () => {
    const done = await raise('done')
    await approveDashboardRequest(REF, done, 'maya', T0)
    await attachSessionToApprovedRequest(REF, done, 'session-1')
    await closeDashboardWork('agent-a', { ended: 'session-1' }, T0)
    const declined = await raise('declined')
    await declineDashboardRequest(REF, declined, 'maya', undefined, T0)
    const open = await raise('open')

    const justBefore = T0 + DASHBOARD_REQUEST_VISIBLE_AFTER_CLOSE_MS - 1
    expect((await listDashboardRequests(REF, OWNER, justBefore)).map((r) => r.id).sort()).toEqual([declined, done, open].sort())
    const after = T0 + DASHBOARD_REQUEST_VISIBLE_AFTER_CLOSE_MS
    expect((await listDashboardRequests(REF, OWNER, after)).map((r) => r.id)).toEqual([open])
    expect((await listDashboardRequests(REF, OWNER, after + 30 * 24 * 60 * 60 * 1000)).map((r) => r.id)).toEqual([open])
  })
})

describe('the agent\'s mark', () => {
  it('goes on the row of the session that made it', async () => {
    const id = await raise()
    await approveDashboardRequest(REF, id, 'maya', T0)
    await attachSessionToApprovedRequest(REF, id, 'session-1')
    expect(await markDashboardChange({ ...REF, sessionId: 'session-1', selector: '#chart', note: 'Each bar is now split by region.', now: T0 + 9 })).toBe(true)
    const rows = await listDashboardRequests(REF, VIC, T0 + 9)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id, kind: 'request', changed: { selector: '#chart', note: 'Each bar is now split by region.', at: T0 + 9 } })
  })

  it('moves a row that began as a mark to the dashboard the agent marks next, so a wrong slug is put right', async () => {
    expect(await markDashboardChange({ agentSlug: 'agent-a', dashboardSlug: 'revenue-dashboard', sessionId: 'chat-typo', selector: '#a', note: 'first', now: T0 })).toBe(true)
    expect(await markDashboardChange({ ...REF, sessionId: 'chat-typo', selector: '#a', note: 'again', now: T0 + 1 })).toBe(true)
    expect(await listDashboardRequests({ agentSlug: 'agent-a', dashboardSlug: 'revenue-dashboard' }, OWNER, T0 + 1)).toEqual([])
    expect(await listDashboardRequests(REF, OWNER, T0 + 1)).toMatchObject([{ kind: 'mark', sessionId: 'chat-typo', changed: { note: 'again' } }])
    // The dashboard it left is told to read again; a mark that stays put tells nobody from here.
    expect(published).toEqual([{ type: 'dashboard_requests_changed', agentSlug: 'agent-a', dashboardSlug: 'revenue-dashboard' }])
  })

  it('makes a row for work that was not started from the dashboard, and the latest mark replaces the one before', async () => {
    expect(await markDashboardChange({ ...REF, sessionId: 'chat', selector: '#a', note: 'first', now: T0 })).toBe(true)
    expect(await markDashboardChange({ ...REF, sessionId: 'chat', selector: '#b', note: 'second', now: T0 + 1 })).toBe(true)
    const rows = await listDashboardRequests(REF, VIC, T0 + 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'mark', status: 'approved', anchor: null, requester: null, sessionId: 'chat', changed: { selector: '#b', note: 'second' } })
  })

  it('reopens a row that an earlier turn closed, until this turn ends', async () => {
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'session-c', now: T0 })
    await closeDashboardWork('agent-a', { ended: 'session-c' }, T0 + 1)
    await markDashboardChange({ ...REF, sessionId: 'session-c', selector: '#chart', note: 'again', now: T0 + 2 })
    expect((await listDashboardRequests(REF, OWNER, T0 + 2))[0]).toMatchObject({ status: 'approved', closedAt: null, changed: { note: 'again' } })
  })

  it('is refused for a session whose work is on another dashboard', async () => {
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'session-c', now: T0 })
    expect(await markDashboardChange({ agentSlug: 'agent-a', dashboardSlug: 'other', sessionId: 'session-c', selector: '#x', note: 'n' })).toBe(false)
    expect((await listDashboardRequests(REF, OWNER, T0))[0].changed).toBeNull()
    expect(await listDashboardRequests({ agentSlug: 'agent-a', dashboardSlug: 'other' }, OWNER, T0)).toEqual([])
  })
})

describe('deleting a dashboard', () => {
  it('removes everything pinned to it, frees its requesters\' limit, and leaves other dashboards alone', async () => {
    await raise()
    await markDashboardChange({ ...REF, sessionId: 'chat', selector: '#a', note: 'n', now: T0 })
    const other = { agentSlug: 'agent-a', dashboardSlug: 'other' }
    await markDashboardChange({ ...other, sessionId: 'chat-2', selector: '#a', note: 'n', now: T0 })
    published.length = 0
    const { deleteDashboardRequestsOfDashboard } = await import('./service')
    await deleteDashboardRequestsOfDashboard(REF)
    expect(await listDashboardRequests(REF, OWNER, T0)).toEqual([])
    expect(await listDashboardRequests(other, OWNER, T0)).toHaveLength(1)
    expect(published).toEqual([{ type: 'dashboard_requests_changed', agentSlug: 'agent-a', dashboardSlug: 'revenue' }])
  })
})

describe('what a person has been shown', () => {
  it('is kept per person and dashboard, only moves forward, and never passes now', async () => {
    const { dashboardWorkSeenThrough, markDashboardWorkSeen } = await import('./service')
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
    expect(await dashboardWorkSeenThrough({ agentSlug: 'agent-a', dashboardSlug: 'other' }, 'nora')).toBe(0)
  })

  it('goes with its dashboard', async () => {
    const { dashboardWorkSeenThrough, deleteDashboardRequestsOfDashboard, markDashboardWorkSeen } = await import('./service')
    await markDashboardWorkSeen(REF, 'nora', T0, T0)
    await deleteDashboardRequestsOfDashboard(REF)
    expect(await dashboardWorkSeenThrough(REF, 'nora')).toBe(0)
  })
})

describe('deleting a session', () => {
  it('removes its row, tells its dashboard, and leaves other sessions and agents alone', async () => {
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'gone', now: T0 })
    await recordDashboardComment({ ...REF, userId: 'maya', anchor: ANCHOR, sessionId: 'kept', now: T0 })
    await recordDashboardComment({ agentSlug: 'agent-b', dashboardSlug: 'revenue', userId: 'maya', anchor: ANCHOR, sessionId: 'gone', now: T0 })
    const pending = await raise()

    await deleteDashboardRequestsBySessionIds('agent-a', ['gone', 'never-existed'])
    expect((await listDashboardRequests(REF, OWNER, T0)).map((r) => r.sessionId).sort()).toEqual([null, 'kept'].sort())
    expect(await statusOf(pending)).toBe('pending')
    expect(await testDb.select().from(schema.dashboardRequests).where(eq(schema.dashboardRequests.agentSlug, 'agent-b')).all()).toHaveLength(1)
    expect(published).toEqual([{ type: 'dashboard_requests_changed', agentSlug: 'agent-a', dashboardSlug: 'revenue' }])
  })
})
