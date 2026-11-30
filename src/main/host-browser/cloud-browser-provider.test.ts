/**
 * The launch and stop every cloud provider shares, over the AppState the test
 * setup installs. Each provider instance stands in for a process that serves
 * the tenant: they share nothing but the record and the provider's cloud.
 */
import { describe, expect, it } from 'vitest'
import { CloudBrowserProvider, type CloudAccount, type ReleaseOutcome } from './cloud-browser-provider'
import type { RecordedSessionState } from './live-session'
import type { HostBrowserProviderStatus } from './types'

/** A provider's cloud: the sessions it runs, shared by every process. */
function fakeCloud() {
  const state = new Map<string, 'running' | 'ended' | 'unknown'>()
  const log: string[] = []
  let made = 0
  let releases: ReleaseOutcome = 'released'
  /** Sessions a profile holds that no record names: browsers from before a restart. */
  const unrecorded = new Map<string, string>()
  const running = () => [...state].filter(([, s]) => s === 'running').map(([id]) => id)
  const account = (withLookup: boolean): CloudAccount => ({
    async connect(sessionId) {
      log.push(`connect ${sessionId}`)
      const found = state.get(sessionId) ?? 'unknown'
      return (found === 'running' ? { state: 'running', connection: { cdpUrl: `cdp:${sessionId}`, watchable: false } } : { state: found }) as RecordedSessionState<{ cdpUrl: string; watchable: boolean }>
    },
    async create(instanceId, agentId) {
      const sessionId = `sess-${++made}`
      state.set(sessionId, 'running')
      log.push(`create ${sessionId} for ${instanceId} on ${agentId}`)
      return { sessionId, connection: { cdpUrl: `cdp:${sessionId}`, watchable: false } }
    },
    async release(sessionId) {
      log.push(`release ${sessionId}`)
      if (releases === 'released') state.set(sessionId, 'ended')
      return releases
    },
    ...(withLookup ? { findUnrecorded: async (instanceId: string) => unrecorded.get(instanceId) ?? null } : {}),
  })
  return { state, log, running, unrecorded, account, failReleases: (outcome: ReleaseOutcome) => { releases = outcome } }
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

    await new FakeCloudProvider(cloud, true).stop('agent-a')
    expect(cloud.running()).toEqual([])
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
