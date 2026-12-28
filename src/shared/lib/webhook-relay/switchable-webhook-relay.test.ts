import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

import { captureException } from '@shared/lib/error-reporting'
import type { ResolvedWebhookRelay, WebhookRelaySelection } from './selection'
import { SwitchableWebhookRelay } from './switchable-webhook-relay'
import { createFakeWebhookRelay, type FakeWebhookRelay } from './testing/fake-webhook-relay'
import type { RelayConsumer, RelayEvent, WebhookRelayKind, WebhookRelaySnapshot } from './types'

/** A fake relay of a given kind that records its lifecycle in a shared journal. */
function relayOf(kind: WebhookRelayKind, name: string, journal: string[]): FakeWebhookRelay {
  const relay = createFakeWebhookRelay()
  Object.assign(relay, {
    kind,
    tasks: [{ type: `${name}.task` }],
    disableEndpoint: async () => { journal.push(`disable ${name}`) },
    start: async () => { journal.push(`start ${name}`) },
    stop: async () => { journal.push(`stop ${name}`) },
    ...(kind === 'local' ? { handleRequest: async () => new Response(name) } : {}),
    createEndpoint: async () => ({ id: `whep_${name}`, url: `https://${name}.test/hooks/whep_${name}`, name, status: 'active' }),
  })
  return relay
}

const LOCAL: WebhookRelaySelection = { provider: 'local', config: { publicUrl: 'https://hooks.test' } }

let journal: string[]
let built: FakeWebhookRelay[]
let resolved: ResolvedWebhookRelay
let resolveError: Error | null
let registeredTasks: string[]
let relay: SwitchableWebhookRelay

function create() {
  relay = new SwitchableWebhookRelay({
    disableLocal: async (id) => id === 'local-id',
    resolve: async () => {
      if (resolveError) throw resolveError
      return resolved
    },
    fallback: () => ({ source: 'default', selection: { provider: 'platform' } }),
    build: (selection) => {
      const kind: WebhookRelayKind = selection.provider === 'platform' || selection.provider === 'local' ? selection.provider : 'unavailable'
      const next = relayOf(kind, `${selection.provider}${built.length + 1}`, journal)
      built.push(next)
      return next
    },
    registerTasks: (tasks) => registeredTasks.push(...tasks.map((task) => task.type)),
  })
  return relay
}

function consumer(id: string, endpointIds: string[], scope = 'local'): RelayConsumer & { accept: ReturnType<typeof vi.fn> } {
  return { id, scope, endpointIds, accept: vi.fn(async () => 'accepted' as const) }
}

beforeEach(() => {
  journal = []
  built = []
  resolved = { source: 'default', selection: { provider: 'platform' } }
  resolveError = null
  registeredTasks = []
  vi.mocked(captureException).mockClear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('SwitchableWebhookRelay', () => {
  it('is a stopped relay until it starts, then runs the one resolved, with its tasks', async () => {
    create()
    expect(relay.kind).toBe('unavailable')
    expect(relay.snapshot().unavailableReason).toBe('stopped')
    expect(relay.resolution()).toBeNull()

    await relay.start()
    expect(relay.kind).toBe('platform')
    expect(relay.resolution()).toEqual(resolved)
    expect(registeredTasks).toEqual(['platform1.task'])
    expect(journal).toEqual(['start platform1'])
  })

  it('carries registrations made before it starts', async () => {
    create()
    const c = consumer('webhook-triggers:local', ['whep_a'])
    relay.register(c)
    await relay.start()
    expect([...built[0].consumers.keys()]).toEqual(['webhook-triggers:local'])
    const event: RelayEvent = { id: 'whe_1', endpointId: 'whep_a', type: 'CUSTOM_WEBHOOK', payload: {}, createdAt: '' }
    await built[0].deliver('webhook-triggers:local', [event])
    expect(c.accept).toHaveBeenCalledWith([event])
  })

  it('switches by stopping the old relay before starting the new one, and carries every registration as it stands', async () => {
    create()
    await relay.start()
    const kept = consumer('integration:1', ['whep_a'], 'sub_a')
    const handle = relay.register(kept)
    handle.update({ endpointIds: ['whep_a', 'whep_b'], scope: 'sub_b' })
    const gone = relay.register(consumer('integration:2', ['whep_c']))
    gone.dispose()

    resolved = { source: 'settings', selection: LOCAL }
    expect(await relay.reconfigure()).toEqual(resolved)

    expect(journal).toEqual(['start platform1', 'stop platform1', 'start local2'])
    expect(relay.kind).toBe('local')
    expect(registeredTasks).toEqual(['platform1.task', 'local2.task'])
    expect([...built[1].consumers.values()].map(({ id, scope, endpointIds }) => ({ id, scope, endpointIds }))).toEqual([
      { id: 'integration:1', scope: 'sub_b', endpointIds: ['whep_a', 'whep_b'] },
    ])
    // The handle a feature kept now acts on the new relay.
    handle.update({ endpointIds: [] })
    expect(built[1].consumers.get('integration:1')?.endpointIds).toEqual([])
    handle.dispose()
    expect(built[1].consumers.size).toBe(0)
  })

  it('leaves the running relay alone when the selection did not change', async () => {
    create()
    await relay.start()
    resolved = { source: 'settings', selection: { provider: 'platform' } }
    await relay.reconfigure()
    expect(built).toHaveLength(1)
    expect(journal).toEqual(['start platform1'])
    expect(relay.resolution()?.source).toBe('settings')
  })

  it('publishes the new relay\'s status after a switch, then the new relay\'s own changes only', async () => {
    create()
    await relay.start()
    const seen: Array<{ kind: WebhookRelayKind; snapshot: WebhookRelaySnapshot }> = []
    relay.onChange((snapshot) => seen.push({ kind: relay.kind, snapshot }))
    resolved = { source: 'settings', selection: LOCAL }
    await relay.reconfigure()
    expect(seen.map((entry) => entry.kind)).toEqual(['local'])

    built[0].setSnapshot({ available: false, unavailableReason: 'platform_disconnected', transport: 'idle', lastClaimAt: null, lastError: null })
    expect(seen).toHaveLength(1)
    built[1].setSnapshot({ available: false, unavailableReason: 'stopped', transport: 'idle', lastClaimAt: null, lastError: null })
    expect(seen.at(-1)).toMatchObject({ kind: 'local', snapshot: { unavailableReason: 'stopped' } })
  })

  it('sends endpoint calls to the relay running now', async () => {
    create()
    await relay.start()
    expect((await relay.createEndpoint('local', { name: 'a' })).id).toBe('whep_platform1')
    resolved = { source: 'settings', selection: LOCAL }
    await relay.reconfigure()
    expect((await relay.createEndpoint('local', { name: 'a' })).id).toBe('whep_local2')
  })

  it('answers webhooks through the relay that receives them here, and tells senders to retry while none runs', async () => {
    create()
    const post = () => relay.handleRequest(new Request('https://hooks.test/hooks/whep_a', { method: 'POST' }))
    // The app takes requests before its services start.
    const early = await post()
    expect(early.status).toBe(503)
    expect(early.headers.get('retry-after')).toBe('60')

    await relay.start()
    expect((await post()).status).toBe(404)

    resolved = { source: 'settings', selection: LOCAL }
    const stopping = Promise.withResolvers<void>()
    Object.assign(built[0], { stop: () => stopping.promise })
    const switching = relay.reconfigure()
    await vi.waitFor(async () => expect((await post()).status).toBe(503))
    stopping.resolve()
    await switching
    expect(await (await post()).text()).toBe('local2')

    await relay.stop()
    expect((await post()).status).toBe(503)
  })

  it('switches without starting anything while stopped, and starts what it switched to when started again', async () => {
    create()
    await relay.start()
    await relay.stop()
    resolved = { source: 'settings', selection: LOCAL }
    await relay.reconfigure()
    expect(journal).toEqual(['start platform1', 'stop platform1'])
    await relay.start()
    expect(journal).toEqual(['start platform1', 'stop platform1', 'start local2'])
    await relay.stop()
    await relay.stop()
    expect(journal.at(-1)).toBe('stop local2')
    expect(journal.filter((line) => line === 'stop local2')).toHaveLength(1)
  })

  it('disables endpoints at their original provider after switching', async () => {
    await relay.start()
    await relay.disableEndpoint('local', 'local-id')
    expect(journal).toEqual(['start platform1'])
    resolved = { source: 'settings', selection: LOCAL }
    await relay.reconfigure()
    await relay.disableEndpoint('local', 'platform-id')
    expect(journal.at(-1)).toBe('disable platform3')
    expect(relay.kind).toBe('local')
  })

  it('keeps the running relay when settings cannot be read during a switch', async () => {
    resolved = { source: 'settings', selection: LOCAL }
    await relay.start()
    const running = relay.current()
    resolveError = new Error('Settings unavailable')
    await expect(relay.reconfigure()).rejects.toThrow('Settings unavailable')
    expect(relay.current()).toBe(running)
    expect(relay.resolution()).toEqual(resolved)
  })

  it('starts with the fallback when the setting can\'t be read, rather than failing boot', async () => {
    resolveError = new Error('database is locked')
    create()
    await expect(relay.start()).resolves.toBeUndefined()
    expect(relay.kind).toBe('platform')
    expect(captureException).toHaveBeenCalled()
  })

  it('applies changes one at a time, each reading the setting as it stands then', async () => {
    create()
    await relay.start()
    resolved = { source: 'settings', selection: LOCAL }
    const first = relay.reconfigure()
    await first
    resolved = { source: 'settings', selection: { provider: 'none' } }
    const second = relay.reconfigure()
    // Asked for again before the last one ran: it goes straight to the latest setting.
    const third = relay.reconfigure()
    await Promise.all([second, third])
    expect(relay.kind).toBe('unavailable')
    expect(journal).toEqual(['start platform1', 'stop platform1', 'start local2', 'stop local2', 'start none3'])
  })

  it('keeps going when the new relay refuses a registration it carries', async () => {
    create()
    await relay.start()
    relay.register(consumer('integration:1', ['whep_a']))
    resolved = { source: 'settings', selection: LOCAL }
    const build = relay['deps'].build
    relay['deps'].build = (selection) => {
      const next = build(selection)
      next.register = () => { throw new Error('endpoint whep_a in scope local already belongs to another consumer') }
      return next
    }
    await relay.reconfigure()
    expect(relay.kind).toBe('local')
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ extra: { consumerId: 'integration:1' } }))
  })

  it('refuses a second registration under one consumer id, as every relay does', async () => {
    create()
    relay.register(consumer('a', []))
    expect(() => relay.register(consumer('a', []))).toThrow('already registered')
  })
})
