/**
 * The launch and stop every cloud provider shares, over the AppState the test
 * setup installs. Each provider instance stands in for a process that serves
 * the tenant: they share nothing but the record and the provider's cloud.
 */
import { describe, expect, it, vi } from 'vitest'
import { appState } from '@shared/lib/app-state'
import { CloudBrowserProvider, type CloudAccount } from './cloud-browser-provider'
import { defineLiveSessions, type RecordedSessionState, type ReleaseOutcome } from './live-session'
import type { HostBrowserProviderStatus } from './types'

/** A provider's cloud: the sessions it runs, shared by every process. */
function fakeCloud() {
  const state = new Map<string, 'running' | 'ended' | 'unknown'>()
  const log: string[] = []
  let made = 0
  let releases: ReleaseOutcome = 'released'
  /** Sessions a profile holds that no record names: browsers from before a restart. */
  const unrecorded = new Map<string, string>()
  /** While set, each of these requests waits for its promise: one under way. */
  const held: { create?: Promise<void>; release?: Promise<void>; lookup?: Promise<void> } = {}
  /** Whether a create hands back a session still live on the profile, as Tab Tender does. */
  let createFindsLive = false
  /** Requests that reached a hold. */
  const waiting: string[] = []
  const pass = async (request: keyof typeof held) => {
    if (held[request]) waiting.push(request)
    await held[request]
  }
  const running = () => [...state].filter(([, s]) => s === 'running').map(([id]) => id)
  const account = (withLookup: boolean): CloudAccount => ({
    async connect(sessionId) {
      log.push(`connect ${sessionId}`)
      const found = state.get(sessionId) ?? 'unknown'
      return (found === 'running' ? { state: 'running', connection: { cdpUrl: `cdp:${sessionId}`, watchable: false } } : { state: found }) as RecordedSessionState<{ cdpUrl: string; watchable: boolean }>
    },
    async create(instanceId, agentId) {
      await pass('create')
      const live = createFindsLive ? running()[0] : undefined
      if (live) {
        log.push(`found ${live} for ${instanceId}`)
        return { sessionId: live, connection: { cdpUrl: `cdp:${live}`, watchable: false }, found: true }
      }
      const sessionId = `sess-${++made}`
      state.set(sessionId, 'running')
      log.push(`create ${sessionId} for ${instanceId} on ${agentId}`)
      return { sessionId, connection: { cdpUrl: `cdp:${sessionId}`, watchable: false } }
    },
    async release(sessionId) {
      log.push(`release ${sessionId}`)
      await pass('release')
      if (releases === 'released') state.set(sessionId, 'ended')
      return releases
    },
    ...(withLookup ? { findUnrecorded: async (instanceId: string) => {
      await pass('lookup')
      return unrecorded.get(instanceId) ?? (createFindsLive ? running()[0] ?? null : null)
    } } : {}),
  })
  /** Holds every request of this kind until the returned function is called. */
  const hold = (request: keyof typeof held) => {
    let resume!: () => void
    held[request] = new Promise<void>((resolve) => { resume = resolve })
    return () => {
      delete held[request]
      resume()
    }
  }
  return {
    state, log, running, unrecorded, account, hold, waiting,
    failReleases: (outcome: ReleaseOutcome) => { releases = outcome },
    findLiveOnCreate: () => { createFindsLive = true },
  }
}

type Cloud = ReturnType<typeof fakeCloud>

class FakeCloudProvider extends CloudBrowserProvider {
  readonly id = 'steel' as const
  readonly name = 'Fake cloud'
  protected readonly accountMissing = 'Fake cloud API key must be configured'
  configured = true

  constructor(private readonly cloud: Cloud, private readonly withLookup = false) {
    super()
  }

  async detect(): Promise<HostBrowserProviderStatus> {
    return { id: this.id, name: this.name, available: this.configured }
  }

  protected async account(): Promise<CloudAccount | null> {
    return this.configured ? this.cloud.account(this.withLookup) : null
  }
}

describe('a cloud browser', () => {
  it('is used again by a launch in another process, not opened twice', async () => {
    const cloud = fakeCloud()
    const first = new FakeCloudProvider(cloud)
    const second = new FakeCloudProvider(cloud)

    expect(await first.launch('agent-a', {}, 'agent-a')).toEqual({ cdpUrl: 'cdp:sess-1' })
    expect(await second.launch('agent-a', {}, 'agent-a')).toEqual({ cdpUrl: 'cdp:sess-1' })

    expect(cloud.running()).toEqual(['sess-1'])
    expect(cloud.log).toEqual(['create sess-1 for agent-a on agent-a', 'connect sess-1'])
  })

  it('is released by a stop in another process', async () => {
    const cloud = fakeCloud()
    const launcher = new FakeCloudProvider(cloud)
    const stopper = new FakeCloudProvider(cloud)
    await launcher.launch('agent-a', {}, 'agent-a')
    expect(await stopper.isRunning('agent-a')).toBe(true)

    await stopper.stop('agent-a')

    expect(cloud.running()).toEqual([])
    expect(await launcher.isRunning('agent-a')).toBe(false)
  })

  it('is released by one stop only when several processes stop it at once', async () => {
    const cloud = fakeCloud()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')

    await Promise.all(Array.from({ length: 3 }, () => new FakeCloudProvider(cloud).stop('agent-a')))

    expect(cloud.log.filter((line) => line.startsWith('release '))).toEqual(['release sess-1'])
  })

  it('is replaced after it ended, by whichever process launches next', async () => {
    const cloud = fakeCloud()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    cloud.state.set('sess-1', 'ended')

    expect(await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')).toEqual({ cdpUrl: 'cdp:sess-2' })
    expect(cloud.running()).toEqual(['sess-2'])
  })

  it('is opened once by launches at once in one process', async () => {
    const cloud = fakeCloud()
    const provider = new FakeCloudProvider(cloud)

    const opened = await Promise.all([provider.launch('agent-a'), provider.launch('agent-a'), provider.launch('agent-a')])

    expect(opened).toEqual(Array(3).fill({ cdpUrl: 'cdp:sess-1' }))
    expect(cloud.log).toEqual(['create sess-1 for agent-a on agent-a'])
  })

  it('opened by a launch under way is released by a stop that came meanwhile', async () => {
    const cloud = fakeCloud()
    const provider = new FakeCloudProvider(cloud)

    const launch = provider.launch('agent-a', {}, 'agent-a')
    await provider.stop('agent-a')

    await expect(launch).resolves.toEqual({ cdpUrl: 'cdp:sess-1' })
    expect(cloud.running()).toEqual([])
  })

  it('stays recorded when its release does not get through, and the next stop releases it', async () => {
    const cloud = fakeCloud()
    const provider = new FakeCloudProvider(cloud)
    await provider.launch('agent-a', {}, 'agent-a')

    cloud.failReleases('failed')
    await provider.stop('agent-a')
    expect(cloud.running()).toEqual(['sess-1'])
    expect(await provider.isRunning('agent-a')).toBe(true)

    cloud.failReleases('released')
    await new FakeCloudProvider(cloud).stop('agent-a')
    expect(cloud.running()).toEqual([])
  })

  it('cannot be opened without the account, and a stop without it leaves the record for one that has it', async () => {
    const cloud = fakeCloud()
    const provider = new FakeCloudProvider(cloud)
    provider.configured = false
    await expect(provider.launch('agent-a')).rejects.toThrow('Fake cloud API key must be configured')

    provider.configured = true
    await provider.launch('agent-a')
    provider.configured = false
    await provider.stop('agent-a')
    expect(cloud.running()).toEqual(['sess-1'])

    await new FakeCloudProvider(cloud).stop('agent-a')
    expect(cloud.running()).toEqual([])
  })

  it('opened before a restart is found on the profile by a stop, when the provider can look it up', async () => {
    const cloud = fakeCloud()
    cloud.state.set('sess-0', 'running')
    cloud.unrecorded.set('agent-a', 'sess-0')

    await new FakeCloudProvider(cloud).stop('agent-a')
    expect(cloud.running()).toEqual(['sess-0'])

    const restarted = new FakeCloudProvider(cloud, true)
    await restarted.stopRecorded('agent-a')
    expect(cloud.running()).toEqual(['sess-0'])
    await restarted.stop('agent-a')
    expect(cloud.running()).toEqual([])
  })
})

describe("the agent's turn", () => {
  it('shows the browser as running in every process while an open is under way, so a deletion stops what it opens', async () => {
    const cloud = fakeCloud()
    const resume = cloud.hold('create')
    const opening = new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    await vi.waitFor(() => expect(cloud.waiting).toEqual(['create']))

    const deleting = new FakeCloudProvider(cloud)
    expect(await deleting.isRunning('agent-a')).toBe(true)
    const stopping = deleting.stopRecorded('agent-a')
    resume()
    await opening
    await stopping

    expect(cloud.running()).toEqual([])
    expect(await deleting.isRunning('agent-a')).toBe(false)
  })

  it('leaves the browser usable when Stop cannot acquire the lease, and lets shutdown retry', async () => {
    const cloud = fakeCloud()
    const opener = new FakeCloudProvider(cloud)
    const connection = await opener.launch('agent-a')
    vi.spyOn(appState(), 'insertIfAbsent').mockRejectedValueOnce(new Error('lease unavailable'))

    await expect(opener.stop('agent-a')).rejects.toThrow('lease unavailable')
    expect(await new FakeCloudProvider(cloud).launch('agent-a')).toEqual(connection)
    expect(cloud.running()).toEqual(['sess-1'])

    await opener.stopAll()
    expect(cloud.running()).toEqual([])
    expect(cloud.log.filter((line) => line.startsWith('release '))).toEqual(['release sess-1'])
  })

  it('keeps a held session for the next shutdown when the record stays unreadable', async () => {
    const cloud = fakeCloud()
    const provider = new FakeCloudProvider(cloud)
    await provider.launch('agent-a')
    const read = vi.spyOn(appState(), 'get').mockRejectedValue(new Error('record unavailable'))

    await expect(provider.stopAll()).rejects.toThrow('record unavailable')
    expect(cloud.running()).toEqual(['sess-1'])
    read.mockRestore()
    await provider.stopAll()
    expect(cloud.running()).toEqual([])
  })

  it('shows the browser as running while sessions are still to be released, and a stop releases them', async () => {
    const cloud = fakeCloud()
    cloud.state.set('sess-0', 'running')
    await defineLiveSessions('steel').write('agent-a', { sessionId: null, unreleased: ['sess-0'] }, null)
    const provider = new FakeCloudProvider(cloud)

    expect(await provider.isRunning('agent-a')).toBe(true)
    await provider.stop('agent-a')
    expect(cloud.running()).toEqual([])
    expect(await provider.isRunning('agent-a')).toBe(false)
  })

  it('makes a stop in another process wait for an open under way, and release what it opened', async () => {
    const cloud = fakeCloud()
    const resume = cloud.hold('create')
    const opening = new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    await vi.waitFor(() => expect(cloud.waiting).toEqual(['create']))

    const stopping = new FakeCloudProvider(cloud).stop('agent-a')
    resume()
    await expect(opening).resolves.toEqual({ cdpUrl: 'cdp:sess-1' })
    await stopping

    expect(cloud.running()).toEqual([])
    expect(await new FakeCloudProvider(cloud).isRunning('agent-a')).toBe(false)
  })

  it('makes an open in another process wait for a release under way, then open a new browser', async () => {
    const cloud = fakeCloud()
    cloud.findLiveOnCreate()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    const resume = cloud.hold('release')
    const stopping = new FakeCloudProvider(cloud).stop('agent-a')
    await vi.waitFor(() => expect(cloud.waiting).toEqual(['release']))
    // The record still names the session being released.
    expect(await new FakeCloudProvider(cloud).isRunning('agent-a')).toBe(true)

    const opening = new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    resume()
    await stopping

    await expect(opening).resolves.toEqual({ cdpUrl: 'cdp:sess-2' })
    expect(cloud.running()).toEqual(['sess-2'])
  })

  it('never lets a stop that looks on the profile end a browser an open recorded after it', async () => {
    const cloud = fakeCloud()
    cloud.findLiveOnCreate()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    await new FakeCloudProvider(cloud).stop('agent-a')
    const resume = cloud.hold('lookup')
    const late = new FakeCloudProvider(cloud, true).stop('agent-a')
    await vi.waitFor(() => expect(cloud.waiting).toEqual(['lookup']))

    const opening = new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    resume()
    await late

    await expect(opening).resolves.toEqual({ cdpUrl: 'cdp:sess-2' })
    expect(cloud.running()).toEqual(['sess-2'])
    expect(await new FakeCloudProvider(cloud).isRunning('agent-a')).toBe(true)
  })
})

describe('stopAll', () => {
  it('releases what this process launched, but not a session another process put in its place', async () => {
    const cloud = fakeCloud()
    const first = new FakeCloudProvider(cloud)
    const second = new FakeCloudProvider(cloud)
    await first.launch('agent-a', {}, 'agent-a')
    await first.launch('agent-b', {}, 'agent-b')
    // agent-b's session ends, and another process opens its next one.
    cloud.state.set('sess-2', 'ended')
    await second.launch('agent-b', {}, 'agent-b')
    expect(await first.isRunning()).toBe(true)

    await first.stopAll()

    expect(cloud.running()).toEqual(['sess-3'])
    expect(await first.isRunning()).toBe(false)
    expect(await second.isRunning('agent-b')).toBe(true)
  })
})

describe('sessionState', () => {
  it('says the agent\'s browser runs while the provider runs its session, whichever process launched it', async () => {
    const cloud = fakeCloud()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')

    expect(await new FakeCloudProvider(cloud).sessionState('agent-a')).toBe('running')
  })

  it('says it ended once the provider ended the session (its timeout)', async () => {
    const cloud = fakeCloud()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    cloud.state.set('sess-1', 'ended')

    expect(await new FakeCloudProvider(cloud).sessionState('agent-a')).toBe('ended')
  })

  it('cannot tell while the provider cannot say what became of the session', async () => {
    const cloud = fakeCloud()
    await new FakeCloudProvider(cloud).launch('agent-a', {}, 'agent-a')
    cloud.state.set('sess-1', 'unknown')

    expect(await new FakeCloudProvider(cloud).sessionState('agent-a')).toBe('unknown')
  })

  it('says a browser ended when its record names only sessions still to release, without asking the provider', async () => {
    const cloud = fakeCloud()
    await defineLiveSessions('steel').write('agent-a', { sessionId: null, unreleased: ['old-sess'] }, null)

    expect(await new FakeCloudProvider(cloud).sessionState('agent-a')).toBe('ended')
    expect(cloud.log).toEqual([])
  })

  it('cannot tell once a stop left no record: a restart forgets records the same way', async () => {
    const cloud = fakeCloud()
    const provider = new FakeCloudProvider(cloud)
    await provider.launch('agent-a', {}, 'agent-a')
    await provider.stop('agent-a')

    expect(await provider.sessionState('agent-a')).toBe('unknown')
    expect(await new FakeCloudProvider(cloud, true).sessionState('agent-a')).toBe('ended')
  })

  it('with no record, asks a provider that can look the agent\'s session up, and cannot tell for one that cannot', async () => {
    const cloud = fakeCloud()
    cloud.unrecorded.set('agent-a', 'old-sess')
    cloud.state.set('old-sess', 'running')

    expect(await new FakeCloudProvider(cloud, true).sessionState('agent-a')).toBe('running')
    expect(await new FakeCloudProvider(cloud, true).sessionState('agent-b')).toBe('ended')
    expect(await new FakeCloudProvider(cloud, false).sessionState('agent-a')).toBe('unknown')
  })

  it('cannot tell without an account', async () => {
    const provider = new FakeCloudProvider(fakeCloud())
    provider.configured = false

    expect(await provider.sessionState('agent-a')).toBe('unknown')
  })
})
