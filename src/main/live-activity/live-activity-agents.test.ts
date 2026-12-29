import { describe, expect, it, vi } from 'vitest'
import { fetchLiveActivityAgents } from './live-activity-agents'
import { MAX_LIVE_ACTIVITY_ROWS } from './live-activity-state'

const BASE = 'http://localhost:4000'

function api(routes: Record<string, unknown>) {
  const requests: string[] = []
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const path = String(input).slice(BASE.length)
    requests.push(path)
    const body = routes[path]
    if (body === undefined) return new Response('{}', { status: 404 })
    return typeof body === 'number' ? new Response('{}', { status: body }) : Response.json(body)
  })
  return {
    requests,
    get: (followed: string[] = []) => fetchLiveActivityAgents(BASE, new Set(followed), fetch as unknown as typeof globalThis.fetch),
  }
}

describe('fetchLiveActivityAgents', () => {
  it('makes no session request with nothing working or waiting, unread results or not', async () => {
    const { requests, get } = api({
      '/api/agents': [{ slug: 'a', name: 'A' }, { slug: 'b', name: 'B', hasUnreadNotifications: true }],
    })
    expect(await get()).toEqual([])
    expect(requests.sort()).toEqual(['/api/agents', '/api/user-settings'])
  })

  it('takes each agent’s most pressing status, and the newest session behind it', async () => {
    const { get } = api({
      '/api/agents': [
        { slug: 'a', name: 'A', avatar: { color: 'tonal-blue', shape: 'pill' }, hasActiveSessions: true, hasSessionsAwaitingInput: true },
        { slug: 'b', name: 'B', hasActiveSessions: true, hasUnreadNotifications: true },
      ],
      '/api/agents/a/sessions?notable=true': [
        { id: 'running', name: 'Running', isActive: true, lastActivityAt: '2026-12-02T00:00:00Z' },
        { id: 'asks', name: 'Asks', isActive: true, isAwaitingInput: true, lastActivityAt: '2026-12-01T00:00:00Z' },
      ],
      '/api/agents/b/sessions?notable=true': [
        { id: 'older', name: 'Older', isActive: true, lastActivityAt: '2026-12-01T00:00:00Z' },
        { id: 'newer', name: 'Newer', isActive: true, lastActivityAt: '2026-12-02T00:00:00Z' },
        { id: 'read-me', name: 'Read me', hasUnreadNotifications: true, lastActivityAt: '2026-12-03T00:00:00Z' },
      ],
    })
    expect(await get()).toEqual([
      { slug: 'a', name: 'A', avatar: { color: 'tonal-blue', shape: 'pill' }, status: 'needsInput', sessionId: 'asks', sessionName: 'Asks', hasUnread: false,
        sessions: { live: [{ id: 'running', name: 'Running' }, { id: 'asks', name: 'Asks' }], unread: [] } },
      { slug: 'b', name: 'B', avatar: undefined, status: 'working', sessionId: 'newer', sessionName: 'Newer', hasUnread: true,
        sessions: { live: [{ id: 'newer', name: 'Newer' }, { id: 'older', name: 'Older' }], unread: [{ id: 'read-me', name: 'Read me' }] } },
    ])
  })

  it('reads the sessions of a followed agent with nothing working, unread or not, ahead of older results', async () => {
    const { get } = api({
      '/api/agents': [{ slug: 'old', name: 'Old', hasUnreadNotifications: true }, { slug: 'a', name: 'A' }, { slug: 'idle', name: 'Idle' }],
      '/api/agents/a/sessions?notable=true': [],
      '/api/agents/old/sessions?notable=true': [{ id: 'o', name: 'O', hasUnreadNotifications: true }],
    })
    expect(await get(['a'])).toMatchObject([
      { slug: 'a', status: 'done', hasUnread: false, sessions: { live: [], unread: [] } },
      { slug: 'old', status: 'done', hasUnread: true, sessions: { live: [], unread: [{ id: 'o', name: 'O' }] } },
    ])
  })

  it('keeps the saved order within a status', async () => {
    const { get } = api({
      '/api/agents': ['a', 'b', 'c'].map((slug) => ({ slug, name: slug, hasActiveSessions: true })),
      '/api/user-settings': { agentOrder: ['c', 'a', 'b'] },
    })
    expect((await get()).map((agent) => agent.slug)).toEqual(['c', 'a', 'b'])
  })

  it('asks for the sessions of the listed rows only', async () => {
    const slugs = Array.from({ length: MAX_LIVE_ACTIVITY_ROWS + 3 }, (_, i) => `a${i}`)
    const { requests, get } = api({ '/api/agents': slugs.map((slug) => ({ slug, name: slug, hasActiveSessions: true })) })
    expect(await get()).toHaveLength(slugs.length)
    expect(requests.filter((path) => path.includes('/sessions'))).toHaveLength(MAX_LIVE_ACTIVITY_ROWS)
  })

  it('still lists an agent whose sessions could not be read, or that waits on no session', async () => {
    const { get } = api({
      '/api/agents': [{ slug: 'a b', name: 'A', hasSessionsAwaitingInput: true }],
      '/api/agents/a%20b/sessions?notable=true': 500,
    })
    expect(await get()).toMatchObject([{ slug: 'a b', status: 'needsInput', sessionId: null, sessions: null }])
  })

  it('drops a malformed row and passes on an avatar this version does not know', async () => {
    const { get } = api({
      '/api/agents': [
        { name: 'no slug', hasActiveSessions: true },
        { slug: 'a', name: 'A', avatar: { color: 'tonal-new', shape: 'star' }, hasActiveSessions: true },
      ],
    })
    expect(await get()).toMatchObject([{ slug: 'a', avatar: { color: 'tonal-new', shape: 'star' } }])
  })

  it('has nothing to show when the API answers with an error', async () => {
    expect(await api({ '/api/agents': 502 }).get()).toEqual([])
  })
})
