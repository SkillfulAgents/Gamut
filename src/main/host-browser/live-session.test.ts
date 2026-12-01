/**
 * The shared record of an agent's live browser session, and the turn every
 * open and stop takes, over the AppState the test setup installs. Each call
 * stands in for a process that serves the tenant: they share nothing but
 * AppState.
 */
import { describe, expect, it, vi } from 'vitest'
import { appState } from '@shared/lib/app-state'
import { closeLiveSession, defineLiveSessions, openLiveSession, releaseOutcomeOf, type RecordedSessionState, type ReleaseOutcome, type SessionBrowser } from './live-session'

const sessions = defineLiveSessions('browserbase')

/** A provider account whose sessions the test starts, ends and breaks. */
function fakeBrowser() {
  const state = new Map<string, 'running' | 'ended' | 'unknown'>()
  const log: string[] = []
  /** The next answers to a release; then 'released'. */
  const releaseAnswers: ReleaseOutcome[] = []
  let made = 0
  const browser: SessionBrowser<string> = {
    async connect(sessionId): Promise<RecordedSessionState<string>> {
      log.push(`connect ${sessionId}`)
      const found = state.get(sessionId) ?? 'unknown'
      return found === 'running' ? { state: 'running', connection: `cdp:${sessionId}` } : { state: found }
    },
    async create() {
      const sessionId = `sess-${++made}`
      state.set(sessionId, 'running')
      log.push(`create ${sessionId}`)
      return { sessionId, connection: `cdp:${sessionId}` }
    },
    async release(sessionId) {
      log.push(`release ${sessionId}`)
      const answer = releaseAnswers.shift() ?? 'released'
      if (answer === 'released') state.set(sessionId, 'ended')
      return answer
    },
  }
  const running = () => [...state].filter(([, s]) => s === 'running').map(([id]) => id)
  return { browser, state, log, running, releaseAnswers }
}

/** The `nth` write of a browser record from now fails (default: the next); the turn's own writes go through. */
function failNextRecordWrite(nth = 1) {
  const compareAndSet = appState().compareAndSet.bind(appState())
  let writes = 0
  vi.spyOn(appState(), 'compareAndSet').mockImplementation(async (key, ...rest) => {
    if (key.namespace.name.endsWith(':live-session') && ++writes === nth) throw new Error('AppState is unreachable')
    return compareAndSet(key, ...rest)
  })
}

describe('the record', () => {
  it('is read back by any process, and removed by a write that names no session', async () => {
    expect(await sessions.read('agent-a')).toBeNull()
    const written = await sessions.write('agent-a', { sessionId: 'sess-1', unreleased: [] }, null)
    expect(await sessions.read('agent-a')).toEqual(written)
    expect(written).toMatchObject({ sessionId: 'sess-1', unreleased: [] })

    expect(await sessions.write('agent-a', { sessionId: null, unreleased: [] }, written)).toBeNull()
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('keeps sessions whose release did not get through, with or without a browser', async () => {
    await sessions.write('agent-a', { sessionId: null, unreleased: ['sess-0'] }, null)
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: null, unreleased: ['sess-0'] })
  })

  it('is written only over the write it was decided from', async () => {
    const first = await sessions.write('agent-a', { sessionId: 'sess-1', unreleased: [] }, null)
    await sessions.write('agent-a', { sessionId: 'sess-2', unreleased: [] }, first)

    await expect(sessions.write('agent-a', { sessionId: 'sess-3', unreleased: [] }, first)).rejects.toThrow('changed outside its turn')
    await expect(sessions.write('agent-a', { sessionId: 'sess-4', unreleased: [] }, null)).rejects.toThrow('changed outside its turn')
    await expect(sessions.write('agent-a', { sessionId: null, unreleased: [] }, first)).rejects.toThrow('changed outside its turn')
    expect((await sessions.read('agent-a'))?.sessionId).toBe('sess-2')
  })

  it('keeps each agent and each provider apart', async () => {
    const platform = defineLiveSessions('platform')
    await sessions.write('agent-a', { sessionId: 'bb-a', unreleased: [] }, null)
    await sessions.write('agent-b', { sessionId: 'bb-b', unreleased: [] }, null)
    await platform.write('agent-a', { sessionId: 'pf-a', unreleased: [] }, null)

    expect((await sessions.read('agent-a'))?.sessionId).toBe('bb-a')
    expect((await sessions.read('agent-b'))?.sessionId).toBe('bb-b')
    expect((await platform.read('agent-a'))?.sessionId).toBe('pf-a')
    expect(await platform.read('agent-b')).toBeNull()
  })

  it('does not expire', async () => {
    vi.useFakeTimers()
    try {
      await sessions.write('agent-a', { sessionId: 'sess-1', unreleased: [] }, null)
      vi.setSystemTime(Date.now() + 400 * 24 * 60 * 60 * 1000)
      expect((await sessions.read('agent-a'))?.sessionId).toBe('sess-1')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the turn', () => {
  it('is seen as busy by any process while an open or stop has it', async () => {
    let release!: () => void
    const holding = sessions.inTurn('agent-a', () => new Promise<void>((resolve) => { release = resolve }))
    await vi.waitFor(async () => expect(await sessions.busy('agent-a')).toBe(true))
    expect(await sessions.busy('agent-b')).toBe(false)

    release()
    await holding
    expect(await sessions.busy('agent-a')).toBe(false)
  })

  it("runs one open or stop of an agent's browser at a time, and other agents' and providers' alongside", async () => {
    const order: string[] = []
    let release!: () => void
    const first = sessions.inTurn('agent-a', async () => {
      order.push('first starts')
      await new Promise<void>((resolve) => { release = resolve })
      order.push('first ends')
    })
    await vi.waitFor(() => expect(order).toEqual(['first starts']))

    const second = sessions.inTurn('agent-a', async () => { order.push('second') })
    await sessions.inTurn('agent-b', async () => { order.push('agent-b') })
    await defineLiveSessions('platform').inTurn('agent-a', async () => { order.push('platform') })
    release()
    await Promise.all([first, second])

    expect(order).toEqual(['first starts', 'agent-b', 'platform', 'first ends', 'second'])
  })
})

describe('openLiveSession', () => {
  it('creates and records a session when the agent has none', async () => {
    const { browser, log } = fakeBrowser()

    expect(await openLiveSession(sessions, 'agent-a', browser)).toEqual({ sessionId: 'sess-1', connection: 'cdp:sess-1', reused: false })
    expect(log).toEqual(['create sess-1'])
    expect((await sessions.read('agent-a'))?.sessionId).toBe('sess-1')
  })

  it('uses the recorded session while it runs, without creating one', async () => {
    const { browser, log } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    log.length = 0

    expect(await openLiveSession(sessions, 'agent-a', browser)).toEqual({ sessionId: 'sess-1', connection: 'cdp:sess-1', reused: true })
    expect(log).toEqual(['connect sess-1'])
  })

  it('replaces a session that ended, and does not release it again', async () => {
    const { browser, state, log } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    state.set('sess-1', 'ended')
    log.length = 0

    expect(await openLiveSession(sessions, 'agent-a', browser)).toMatchObject({ sessionId: 'sess-2', reused: false })
    expect(log).toEqual(['connect sess-1', 'create sess-2'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-2', unreleased: [] })
  })

  it('replaces a session it cannot reach and releases it, since it may still run', async () => {
    const { browser, state, log, running } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    state.set('sess-1', 'unknown')
    log.length = 0

    expect(await openLiveSession(sessions, 'agent-a', browser)).toMatchObject({ sessionId: 'sess-2', reused: false })
    // Released only once the new one is recorded: until then it was still the agent's browser.
    expect(log).toEqual(['connect sess-1', 'create sess-2', 'release sess-1'])
    expect(running()).toEqual(['sess-2'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-2', unreleased: [] })
  })

  it('keeps a replaced session whose release does not get through, for the next stop', async () => {
    const { browser, state, running, releaseAnswers } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    state.set('sess-1', 'unknown')
    releaseAnswers.push('failed')

    await openLiveSession(sessions, 'agent-a', browser)
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-2', unreleased: ['sess-1'] })

    state.set('sess-1', 'running')
    await closeLiveSession(sessions, 'agent-a', browser)
    expect(running()).toEqual([])
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('keeps the launch when only recording the released sessions after it fails', async () => {
    const { browser, state, running } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    state.set('sess-1', 'unknown')
    failNextRecordWrite(2)

    expect(await openLiveSession(sessions, 'agent-a', browser)).toMatchObject({ sessionId: 'sess-2', reused: false })
    expect(running()).toEqual(['sess-2'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-2', unreleased: ['sess-1'] })
  })

  it('creates one session when several processes launch at once', async () => {
    const { browser, log, running } = fakeBrowser()

    const opened = await Promise.all(Array.from({ length: 5 }, () => openLiveSession(sessions, 'agent-a', browser)))

    expect(log.filter((line) => line.startsWith('create '))).toEqual(['create sess-1'])
    expect(running()).toEqual(['sess-1'])
    expect(new Set(opened.map((o) => o.connection))).toEqual(new Set(['cdp:sess-1']))
    expect(opened.filter((o) => !o.reused)).toHaveLength(1)
  })

  it('creates one session when several processes replace an ended one at once', async () => {
    const { browser, state, log, running } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    state.set('sess-1', 'ended')

    await Promise.all(Array.from({ length: 4 }, () => openLiveSession(sessions, 'agent-a', browser)))

    expect(log.filter((line) => line.startsWith('create '))).toEqual(['create sess-1', 'create sess-2'])
    expect(running()).toEqual(['sess-2'])
  })

  it('does not release the session it replaces when the provider hands that same one back', async () => {
    const { browser, state, log, running } = fakeBrowser()
    await sessions.write('agent-a', { sessionId: 'sess-0', unreleased: [] }, null)
    state.set('sess-0', 'unknown')
    browser.create = async () => {
      state.set('sess-0', 'running')
      return { sessionId: 'sess-0', connection: 'cdp:sess-0', found: true }
    }

    expect(await openLiveSession(sessions, 'agent-a', browser)).toMatchObject({ sessionId: 'sess-0', reused: false })
    expect(log).toEqual(['connect sess-0'])
    expect(running()).toEqual(['sess-0'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-0', unreleased: [] })
  })

  it('releases the session it created when it cannot be recorded, and fails', async () => {
    const { browser, running } = fakeBrowser()
    failNextRecordWrite()

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('AppState is unreachable')

    expect(running()).toEqual([])
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('keeps a new session for a later Stop when both its first write and release fail', async () => {
    const { browser, running, releaseAnswers } = fakeBrowser()
    failNextRecordWrite()
    releaseAnswers.push('failed')

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('AppState is unreachable')
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: null, unreleased: ['sess-1'] })

    await closeLiveSession(defineLiveSessions('browserbase'), 'agent-a', browser)
    expect(running()).toEqual([])
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('preserves the previous browser and pending releases when a replacement cannot be recorded', async () => {
    const { browser, state, releaseAnswers } = fakeBrowser()
    await sessions.write('agent-a', { sessionId: 'current', unreleased: ['older'] }, null)
    state.set('current', 'unknown')
    const failure = new Error('record store temporarily unavailable')
    vi.spyOn(sessions, 'write').mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
    releaseAnswers.push('failed', 'failed')

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow(failure.message)
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'current', unreleased: ['older', 'sess-1'] })
  })

  it('preserves a newly recorded browser when only the reply to its write was lost', async () => {
    const { browser, log, running } = fakeBrowser()
    const write = sessions.write.bind(sessions)
    vi.spyOn(sessions, 'write').mockImplementationOnce(async (...args) => {
      await write(...args)
      throw new Error('reply lost')
    })

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('reply lost')
    expect(log).toEqual(['create sess-1'])
    expect(running()).toEqual(['sess-1'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-1', unreleased: [] })
  })

  it('takes a fresh lease to release a browser created just as the original lease was lost', async () => {
    const { browser, running } = fakeBrowser()
    const compareAndSet = appState().compareAndSet.bind(appState())
    vi.spyOn(appState(), 'compareAndSet').mockImplementationOnce(async (key, ...rest) => {
      expect(key.namespace.name).toBe('claim:browser-session')
      await appState().consume(key)
      return compareAndSet(key, ...rest)
    })
    const release = browser.release
    const heldAtRelease: boolean[] = []
    browser.release = async (id) => {
      heldAtRelease.push(await sessions.busy('agent-a'))
      return release(id)
    }

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow(/lease/i)
    expect(heldAtRelease).toEqual([true])
    expect(running()).toEqual([])
  })

  it('does not release a session found on the profile when it cannot be recorded: the agent may be using it', async () => {
    const { browser, state, log, running } = fakeBrowser()
    state.set('sess-0', 'running')
    browser.create = async () => ({ sessionId: 'sess-0', connection: 'cdp:sess-0', found: true })
    failNextRecordWrite()

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('AppState is unreachable')

    expect(log).toEqual([])
    expect(running()).toEqual(['sess-0'])
  })

  it("fails with the record's error, not the release's, when both fail", async () => {
    const { browser } = fakeBrowser()
    failNextRecordWrite()
    browser.release = async () => {
      throw new Error('the release failed too')
    }

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('AppState is unreachable')
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: null, unreleased: ['sess-1'] })
  })

  it('creates nothing when the record cannot be read', async () => {
    const { browser, log } = fakeBrowser()
    vi.spyOn(appState(), 'get').mockRejectedValueOnce(new Error('AppState is unreachable'))

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('AppState is unreachable')
    expect(log).toEqual([])
  })

  it('records nothing when the session cannot be created', async () => {
    const { browser } = fakeBrowser()
    browser.create = async () => {
      throw new Error('Failed to create Browserbase session: 500')
    }

    await expect(openLiveSession(sessions, 'agent-a', browser)).rejects.toThrow('Failed to create')
    expect(await sessions.read('agent-a')).toBeNull()
  })
})

describe('closeLiveSession', () => {
  it('releases the recorded session and removes the record, once when several processes stop at once', async () => {
    const { browser, log, running } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    log.length = 0

    await Promise.all(Array.from({ length: 3 }, () => closeLiveSession(sessions, 'agent-a', browser)))

    expect(log).toEqual(['release sess-1'])
    expect(running()).toEqual([])
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('keeps the session recorded until its release is answered', async () => {
    const { browser } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)
    let seen: unknown
    const release = browser.release
    browser.release = async (sessionId) => {
      seen = (await sessions.read('agent-a'))?.sessionId
      return release(sessionId)
    }

    await closeLiveSession(sessions, 'agent-a', browser)
    expect(seen).toBe('sess-1')
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('keeps a session whose release does not get through, and drops one the provider refuses', async () => {
    const { browser, running, releaseAnswers } = fakeBrowser()
    await openLiveSession(sessions, 'agent-a', browser)

    releaseAnswers.push('failed')
    await closeLiveSession(sessions, 'agent-a', browser)
    expect(running()).toEqual(['sess-1'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-1', unreleased: [] })

    releaseAnswers.push('refused')
    await closeLiveSession(sessions, 'agent-a', browser)
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('asks again for every unreleased session, and keeps those that still do not go', async () => {
    const { browser, state, log, releaseAnswers } = fakeBrowser()
    for (const id of ['sess-1', 'old-1', 'old-2']) state.set(id, 'running')
    await sessions.write('agent-a', { sessionId: 'sess-1', unreleased: ['old-1', 'old-2'] }, null)
    releaseAnswers.push('released', 'failed')

    await closeLiveSession(sessions, 'agent-a', browser)

    expect(log).toEqual(['release sess-1', 'release old-1', 'release old-2'])
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: null, unreleased: ['old-1'] })
  })

  it('releases the live session found on the profile when nothing is recorded, and records it when that release fails', async () => {
    const { browser, state, releaseAnswers } = fakeBrowser()
    state.set('sess-0', 'running')
    browser.findUnrecorded = async () => 'sess-0'

    releaseAnswers.push('failed')
    await closeLiveSession(sessions, 'agent-a', browser)
    expect(await sessions.read('agent-a')).toMatchObject({ sessionId: 'sess-0', unreleased: [] })

    await closeLiveSession(sessions, 'agent-a', browser)
    expect(state.get('sess-0')).toBe('ended')
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('releases a session once when the profile lookup finds one the record still lists', async () => {
    const { browser, state, log } = fakeBrowser()
    state.set('sess-0', 'running')
    await sessions.write('agent-a', { sessionId: null, unreleased: ['sess-0'] }, null)
    browser.findUnrecorded = async () => 'sess-0'

    await closeLiveSession(sessions, 'agent-a', browser)

    expect(log).toEqual(['release sess-0'])
    expect(await sessions.read('agent-a')).toBeNull()
  })

  it('with `only`, ends nothing unless the record still names that session', async () => {
    const { browser, log } = fakeBrowser()
    browser.findUnrecorded = async () => 'sess-9'
    await sessions.write('agent-a', { sessionId: 'sess-2', unreleased: [] }, null)

    await closeLiveSession(sessions, 'agent-a', browser, 'sess-1')
    await closeLiveSession(sessions, 'agent-b', browser, 'sess-1')
    expect(log).toEqual([])
    expect((await sessions.read('agent-a'))?.sessionId).toBe('sess-2')

    await closeLiveSession(sessions, 'agent-a', browser, 'sess-2')
    expect(log).toEqual(['release sess-2'])
  })
})

describe('releaseOutcomeOf', () => {
  it('keeps for another try a release that may go through: a refused credential, a 429 or a 5xx', () => {
    expect([200, 204].map(releaseOutcomeOf)).toEqual(['released', 'released'])
    expect([401, 403, 429, 500, 503].map(releaseOutcomeOf)).toEqual(Array(5).fill('failed'))
    expect([400, 404, 409].map(releaseOutcomeOf)).toEqual(Array(3).fill('refused'))
  })
})
