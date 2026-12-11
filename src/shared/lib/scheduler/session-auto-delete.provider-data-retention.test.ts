// @libsql-must-pass
import { agentFixture } from '../agent-actor/testing/agent-fixture'
import '../agent-actor/local-agent-registry'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SessionInfo } from '@shared/lib/types/agent'
import { perTestDatabase } from '@shared/lib/db/testing/per-test-database'
import { agentConnectedAccounts, agentSessions, connectedAccounts, user } from '@shared/lib/db/schema'
import { eq } from 'drizzle-orm'

// ============================================================================
// SUP-1877: a session that read YouTube data is deleted after at most 30 days
// without activity while the account it read from is still connected to
// Gamut, and after 7 once it has been disconnected (deleted, or its owner
// removed). Turning an agent's access off, or the provider revoking or
// expiring the account, is not a disconnect: those sessions keep 30. The
// agent's other sessions keep the normal auto-delete. Same sweep, same skips (starred, running, pending wake);
// the accounts are real database rows, the marks are session metadata.
// ============================================================================

const database = perTestDatabase()
vi.mock('@shared/lib/db', () => ({ get db() { return database.db } }))

const mockListAgents = vi.fn()
const mockListSessions = vi.fn()
const mockReadSessionMetadata = vi.fn()
const mockDeleteSessionsBatch = vi.fn((_slug: string, _ids: string[]): Promise<string[]> => Promise.resolve([]))
const mockReadAgentPreferences = vi.fn()
const mockGetSettings = vi.fn()
const mockActiveIds = vi.fn((_agentSlug: string): string[] => [])
const mockPendingWakes = vi.fn((_slug: string) => Promise.resolve(new Set<string>()))
const mockCaptureException = vi.fn()

vi.mock('@shared/lib/services/agent-service', () => ({
  listAgents: () => mockListAgents(),
}))

vi.mock('@shared/lib/services/session-service', () => ({
  listSessions: (slug: string) => mockListSessions(slug),
  readSessionMetadata: (slug: string) => mockReadSessionMetadata(slug),
  deleteSessionsBatch: (store: { slug: string }, ids: string[]) => mockDeleteSessionsBatch(store.slug, ids),
}))

vi.mock('@shared/lib/services/agent-preferences-service', () => ({
  readStoredAgentPreferences: (slug: string) => mockReadAgentPreferences(slug),
}))

vi.mock('@shared/lib/config/settings', () => ({
  getSettings: () => mockGetSettings(),
}))

vi.mock('@shared/lib/auth/mode', () => ({
  isAuthMode: () => false,
}))

vi.mock('@shared/lib/error-reporting', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}))

vi.mock('@shared/lib/container/container-host', async () => {
  const { hostFromManagerMock } = await import('@shared/lib/agent-actor/testing/host-from-manager-mock')
  return { containerHost: hostFromManagerMock({ getClient: () => ({ releaseSession: async () => true, deleteSession: async () => true }) }) }
})

vi.mock('@shared/lib/agent-actor/live/live-sessions', async () => ({
  LiveSessions: (await import('@shared/lib/agent-actor/testing/live-sessions-double')).liveSessionsDouble({
    activeIds: (agentSlug) => mockActiveIds(agentSlug),
    unsubscribe: () => {},
  }),
}))

vi.mock('@shared/lib/services/scheduled-task-service', () => ({
  listSessionIdsWithPendingWakes: (slug: string) => mockPendingWakes(slug),
}))

import { sessionAutoDeleteMonitor } from './session-auto-delete-monitor'

const DAY = 86_400_000
const HOUR = 3_600_000
const AGENT = 'video-agent'
const READ_YT = { providerData: { youtube: { accountIds: ['yt'] } } }

function makeSession(id: string, inactiveFor: number): SessionInfo {
  const now = Date.now()
  return { id, agentSlug: AGENT, name: id, createdAt: new Date(now - inactiveFor - DAY), lastActivityAt: new Date(now - inactiveFor) }
}

async function connectAccount(id: string, toolkitSlug: string, agentSlug = AGENT, status: 'active' | 'revoked' | 'expired' = 'active') {
  const now = new Date()
  await database.db.insert(connectedAccounts).values({
    id, providerConnectionId: `conn-${id}`, providerName: 'composio', toolkitSlug, displayName: id, status, createdAt: now, updatedAt: now,
  }).run()
  await database.db.insert(agentConnectedAccounts).values({ id: `map-${id}-${agentSlug}`, agentSlug, connectedAccountId: id, createdAt: now }).run()
}

async function sweep() {
  await Reflect.get(sessionAutoDeleteMonitor, 'cleanupAllAgents').call(sessionAutoDeleteMonitor)
}

function deletedIds(): string[] {
  return mockDeleteSessionsBatch.mock.calls.flatMap(([, ids]) => ids).sort()
}

describe('session auto-delete: provider data retention (YouTube), per session', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-07T12:00:00Z'), toFake: ['Date'] })
    vi.clearAllMocks()
    mockGetSettings.mockReturnValue({ app: {} })
    mockListAgents.mockResolvedValue([agentFixture(AGENT)])
    mockReadAgentPreferences.mockResolvedValue({})
    mockReadSessionMetadata.mockResolvedValue({})
    mockActiveIds.mockReturnValue([])
    mockPendingWakes.mockResolvedValue(new Set())
    mockDeleteSessionsBatch.mockImplementation((_slug: string, ids: string[]) => Promise.resolve(ids))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // --------------------------------------------------------------------------
  // While the account is assigned: at most 30 days
  // --------------------------------------------------------------------------

  it('deletes a session that read YouTube at 30 days inactive, not 29, with auto-delete off; the same agent\'s other sessions stay', async () => {
    await connectAccount('yt', 'youtube')
    mockListSessions.mockResolvedValue([
      makeSession('read-day30', 30 * DAY + HOUR),
      makeSession('read-day29', 29 * DAY + 23 * HOUR),
      makeSession('plain-day300', 300 * DAY),
    ])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day30': READ_YT, 'read-day29': READ_YT })

    await sweep()

    expect(deletedIds()).toEqual(['read-day30'])
  })

  it('holds a marked session to 30 under a longer setting (90), while unmarked ones follow 90', async () => {
    await connectAccount('yt', 'youtube')
    mockReadAgentPreferences.mockResolvedValue({ autoDeleteInactiveDays: 90 })
    mockListSessions.mockResolvedValue([makeSession('read-day45', 45 * DAY), makeSession('plain-day45', 45 * DAY), makeSession('plain-day91', 91 * DAY)])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day45': READ_YT })

    await sweep()

    expect(deletedIds()).toEqual(['plain-day91', 'read-day45'])
  })

  it('keeps a shorter setting (10) for a marked session', async () => {
    await connectAccount('yt', 'youtube')
    mockReadAgentPreferences.mockResolvedValue({ autoDeleteInactiveDays: 10 })
    mockListSessions.mockResolvedValue([makeSession('read-day11', 11 * DAY), makeSession('read-day9', 9 * DAY)])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day11': READ_YT, 'read-day9': READ_YT })

    await sweep()

    expect(deletedIds()).toEqual(['read-day11'])
  })

  it('does not list the sessions of an agent with auto-delete off and no marked session', async () => {
    await connectAccount('yt', 'youtube')
    mockReadSessionMetadata.mockResolvedValue({ s: { starred: true } })

    await sweep()

    expect(mockListSessions).not.toHaveBeenCalled()
    expect(mockDeleteSessionsBatch).not.toHaveBeenCalled()
  })

  it('still skips starred, running and wake-pending marked sessions', async () => {
    await connectAccount('yt', 'youtube')
    mockListSessions.mockResolvedValue(['starred', 'running', 'sleeping', 'plain'].map((id) => makeSession(id, 60 * DAY)))
    mockReadSessionMetadata.mockResolvedValue({
      starred: { ...READ_YT, starred: true }, running: READ_YT, sleeping: READ_YT, plain: READ_YT,
    })
    mockActiveIds.mockReturnValue(['running'])
    mockPendingWakes.mockResolvedValue(new Set(['sleeping']))

    await sweep()

    expect(deletedIds()).toEqual(['plain'])
  })

  // --------------------------------------------------------------------------
  // Once the account is disconnected from Gamut: 7 days
  // --------------------------------------------------------------------------

  const marked8and6AndPlain8 = () => {
    mockListSessions.mockResolvedValue([
      makeSession('read-day8', 8 * DAY),
      makeSession('read-day6', 6 * DAY),
      makeSession('plain-day8', 8 * DAY),
    ])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day8': READ_YT, 'read-day6': READ_YT })
  }

  it('after the account is deleted, a marked session goes at 7 days inactive; unmarked ones and newer marked ones stay', async () => {
    await connectAccount('yt', 'youtube')
    await database.db.delete(connectedAccounts).where(eq(connectedAccounts.id, 'yt')).run()
    marked8and6AndPlain8()

    await sweep()

    expect(deletedIds()).toEqual(['read-day8'])
  })

  it('after the account\'s owner is removed (their accounts go with them), the same 7 days', async () => {
    const now = new Date()
    await database.db.insert(user).values({ id: 'owner', name: 'Owner', email: 'owner@example.test', emailVerified: true, createdAt: now, updatedAt: now }).run()
    await connectAccount('yt', 'youtube')
    await database.db.update(connectedAccounts).set({ userId: 'owner' }).where(eq(connectedAccounts.id, 'yt')).run()
    await database.db.delete(user).where(eq(user.id, 'owner')).run()
    marked8and6AndPlain8()

    await sweep()

    expect(deletedIds()).toEqual(['read-day8'])
  })

  it.each([
    ['its agent\'s access is turned off (unassigned)', async () => {
      await database.db.delete(agentConnectedAccounts).where(eq(agentConnectedAccounts.connectedAccountId, 'yt')).run()
    }],
    ['it is assigned to another agent only', async () => {
      await database.db.update(agentConnectedAccounts).set({ agentSlug: 'other-agent' }).where(eq(agentConnectedAccounts.connectedAccountId, 'yt')).run()
    }],
    ['the provider reports it revoked', async () => {
      await database.db.update(connectedAccounts).set({ status: 'revoked' }).where(eq(connectedAccounts.id, 'yt')).run()
    }],
    ['it has expired', async () => {
      await database.db.update(connectedAccounts).set({ status: 'expired' }).where(eq(connectedAccounts.id, 'yt')).run()
    }],
  ])('keeps the 30-day rule when the account is still connected to Gamut but %s', async (_how, change) => {
    await connectAccount('yt', 'youtube')
    await change()
    mockListSessions.mockResolvedValue([makeSession('read-day8', 8 * DAY), makeSession('read-day31', 31 * DAY)])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day8': READ_YT, 'read-day31': READ_YT })

    await sweep()

    expect(deletedIds()).toEqual(['read-day31'])
  })

  it('keeps the 30-day rule when only one of the two accounts the session read from is deleted', async () => {
    await connectAccount('yt', 'youtube')
    await connectAccount('yt-2', 'youtube')
    await database.db.delete(connectedAccounts).where(eq(connectedAccounts.id, 'yt')).run()
    mockListSessions.mockResolvedValue([makeSession('read-day8', 8 * DAY)])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day8': { providerData: { youtube: { accountIds: ['yt', 'yt-2'] } } } })

    await sweep()

    expect(mockDeleteSessionsBatch).not.toHaveBeenCalled()
  })

  it('a failing account lookup is reported, and marked sessions get the 30-day rule rather than a guessed disconnect', async () => {
    mockListSessions.mockResolvedValue([makeSession('read-day8', 8 * DAY), makeSession('read-day31', 31 * DAY)])
    mockReadSessionMetadata.mockResolvedValue({ 'read-day8': READ_YT, 'read-day31': READ_YT })
    const select = vi.spyOn(database.db, 'select').mockImplementation(() => { throw new Error('db down') })

    await sweep()

    select.mockRestore()
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: expect.objectContaining({ service: 'session-auto-delete' }) }))
    expect(deletedIds()).toEqual(['read-day31'])
  })
})

describe('the session mark the proxy writes, in the real session index', () => {
  async function storedMeta(sessionId: string) {
    const row = await database.db.select({ metadata: agentSessions.metadata }).from(agentSessions)
      .where(eq(agentSessions.sessionId, sessionId)).get()
    return row?.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : null
  }

  it('adds each account once, keeps the rest of the metadata, and leaves an unknown session alone', async () => {
    await database.db.insert(agentSessions).values({ agentSlug: AGENT, sessionId: 's1', metadata: JSON.stringify({ name: 'Research', starred: true }) }).run()
    const actor = agentFixture(AGENT)

    await actor.sessions.recordProviderData('s1', 'youtube', 'yt')
    await actor.sessions.recordProviderData('s1', 'youtube', 'yt')
    await actor.sessions.recordProviderData('s1', 'youtube', 'yt-2')
    await actor.sessions.recordProviderData('unknown', 'youtube', 'yt')

    expect(await storedMeta('s1')).toEqual({ name: 'Research', starred: true, providerData: { youtube: { accountIds: ['yt', 'yt-2'] } } })
    expect(await storedMeta('unknown')).toBeNull()
  })
})
