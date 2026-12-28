import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiTarget } from '@shared/lib/api-target'
import { registerTasks } from '@shared/lib/background-work/testing/register-tasks'
import type { LiveActivityBridge, LiveActivityCommand } from './live-activity-bridge'
import type { LiveActivityReply } from './live-activity-schema'
import { DEBOUNCE_MS, END_ON_QUIT_TIMEOUT_MS, LiveActivitySync, RETRY_MS, SHOWN_POLL_MS } from './live-activity-sync'

const LOCAL = 'http://localhost:4000'
const CLOUD = 'http://localhost:4000/cloud/SECRET-PROXY-KEY'

const working = (slug: string) => ({ slug, name: slug, hasActiveSessions: true })
const idle = (slug: string) => ({ slug, name: slug })

function setup() {
  const agents: Record<string, unknown[] | 'unreachable'> = { [LOCAL]: [], [CLOUD]: [] }
  /** Holds the next agents request until released. */
  let gate: Promise<void> | null = null
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = String(input)
    if (!url.endsWith('/api/agents')) return Response.json([])
    const answer = agents[url.slice(0, -'/api/agents'.length)]
    await gate
    if (answer === 'unreachable') throw new TypeError('fetch failed')
    return Response.json(answer)
  })
  const commands: LiveActivityCommand[] = []
  let reply: LiveActivityReply = { ok: true }
  const bridge: LiveActivityBridge = {
    apply: vi.fn(async (command) => {
      commands.push(command)
      return reply
    }),
  }
  const state = { target: 'local' as ApiTarget }
  let agentStatusChanged = () => {}
  const unsubscribe = vi.fn()
  const sync = new LiveActivitySync({
    bridge,
    scheme: 'superagent',
    activeTarget: async () => ({ target: state.target, baseUrl: state.target === 'cloud' ? CLOUD : LOCAL }),
    onAgentStatusChange: (listener) => {
      agentStatusChanged = listener
      return unsubscribe
    },
    fetch: fetch as unknown as typeof globalThis.fetch,
  })
  registerTasks(sync)
  return {
    sync, agents, commands, bridge, state, unsubscribe,
    agentStatusChanged: () => agentStatusChanged(),
    reply: (next: LiveActivityReply) => { reply = next },
    hold: () => {
      let release = () => {}
      gate = new Promise((resolve) => { release = () => { gate = null; resolve() } })
      return () => release()
    },
    listRequests: () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/agents')).length,
    /** The slugs of each update sent; null for an end. */
    sent: () => commands.map((c) => (c.op === 'sync' ? c.state && c.state.agents.map((a) => a.id) : c.op)),
  }
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('LiveActivitySync', () => {
  it('starts it when an agent works, says nothing while nothing moves, and ends it when none does', async () => {
    const t = setup()
    t.agents[LOCAL] = [working('a')]
    t.sync.start()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toEqual([['a']])

    await pass(SHOWN_POLL_MS)
    expect(t.listRequests()).toBe(2)
    expect(t.sent()).toEqual([['a']])

    t.agents[LOCAL] = [idle('a')]
    await pass(SHOWN_POLL_MS)
    expect(t.sent()).toEqual([['a'], null])
  })

  it('asks the API nothing while nothing is shown, until an agent’s status changes', async () => {
    const t = setup()
    t.sync.start()
    await pass(DEBOUNCE_MS)
    await pass(60 * 60_000)
    expect(t.listRequests()).toBe(1)

    t.agents[LOCAL] = [working('a')]
    t.agentStatusChanged()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toEqual([null, ['a']])
  })

  it('ends one a crash left in the menu bar, with nothing working', async () => {
    const t = setup()
    t.sync.start()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toEqual([null])
  })

  it('covers a burst of events with one refresh', async () => {
    const t = setup()
    t.sync.start()
    for (let i = 0; i < 5; i++) t.sync.localAgentsChanged()
    await pass(DEBOUNCE_MS)
    expect(t.listRequests()).toBe(1)
  })

  it('tries a start refused for want of a window again when one shows, and on a slow poll', async () => {
    const t = setup()
    t.agents[LOCAL] = [working('a')]
    t.reply({ ok: false, count: 0, error: 'visibility' })
    t.sync.start()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toHaveLength(1)
    await pass(RETRY_MS)
    expect(t.sent()).toHaveLength(2)

    t.reply({ ok: true })
    t.sync.windowAvailable()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toHaveLength(3)
    // Up now, so windows no longer matter.
    t.sync.windowAvailable()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toHaveLength(3)
  })

  it('does not keep asking once Live Activities are turned off for the app', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t = setup()
    t.agents[LOCAL] = [working('a')]
    t.reply({ ok: false, count: 0, error: 'denied' })
    t.sync.start()
    await pass(DEBOUNCE_MS)
    await pass(60 * 60_000)
    expect(t.sent()).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('leaves it as it is when the API cannot be reached, and asks again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const t = setup()
    t.agents[LOCAL] = [working('a')]
    t.sync.start()
    await pass(DEBOUNCE_MS)
    t.agents[LOCAL] = 'unreachable'
    await pass(SHOWN_POLL_MS)
    expect(t.sent()).toEqual([['a']])
    expect(error).toHaveBeenCalledTimes(1)
    t.agents[LOCAL] = [working('b')]
    await pass(SHOWN_POLL_MS)
    expect(t.sent()).toEqual([['a'], ['b']])
  })

  it('tries again after a failure with nothing on screen, so a working agent is not missed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const t = setup()
    t.sync.start()
    await pass(DEBOUNCE_MS)
    t.agents[LOCAL] = 'unreachable'
    t.agentStatusChanged()
    await pass(DEBOUNCE_MS)
    t.agents[LOCAL] = [working('a')]
    await pass(RETRY_MS)
    expect(t.sent()).toEqual([null, ['a']])
  })

  it('still ends an activity after an update the bridge could not carry out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t = setup()
    t.agents[LOCAL] = [working('a')]
    t.sync.start()
    await pass(DEBOUNCE_MS)
    t.reply({ ok: false, error: 'invalid command' })
    t.agents[LOCAL] = [working('a'), working('b')]
    await pass(SHOWN_POLL_MS)
    t.reply({ ok: true })
    t.agents[LOCAL] = []
    await pass(RETRY_MS)
    expect(t.sent()).toEqual([['a'], ['a', 'b'], null])
  })

  it('never shows the previous Superagent’s agents after a switch, however late they answer', async () => {
    const t = setup()
    t.agents[LOCAL] = [working('on-this-computer')]
    t.agents[CLOUD] = [working('in-the-cloud')]
    const release = t.hold()
    t.sync.start()
    await pass(DEBOUNCE_MS)
    t.state.target = 'cloud'
    t.sync.targetSwitched()
    release()
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toEqual([['in-the-cloud']])
  })

  it('ignores this computer’s events while driving the cloud workspace', async () => {
    const t = setup()
    t.state.target = 'cloud'
    t.sync.start()
    await pass(DEBOUNCE_MS)
    t.sync.localAgentsChanged()
    await pass(DEBOUNCE_MS)
    expect(t.listRequests()).toBe(1)
  })

  it('ends it on quit, once, and a refresh still in flight does not bring it back', async () => {
    const t = setup()
    t.agents[LOCAL] = [working('a')]
    t.sync.start()
    await pass(DEBOUNCE_MS)
    t.agents[LOCAL] = [working('a'), working('b')]
    const release = t.hold()
    await pass(SHOWN_POLL_MS)
    await t.sync.stop()
    release()
    await pass(60 * 60_000)
    await t.sync.stop()
    expect(t.sent()).toEqual([['a'], null])
    expect(t.unsubscribe).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not hold up quitting when macOS does not answer', async () => {
    const t = setup()
    t.sync.start()
    await pass(DEBOUNCE_MS)
    vi.mocked(t.bridge.apply).mockReturnValue(new Promise(() => {}))
    const stopped = vi.fn()
    void t.sync.stop().then(stopped)
    await pass(END_ON_QUIT_TIMEOUT_MS)
    expect(stopped).toHaveBeenCalled()
  })

  it('shows a fixture in place of the real agents until it is taken away', async () => {
    const t = setup()
    t.agents[LOCAL] = [working('real')]
    t.sync.start()
    t.sync.showFixture([{ slug: 'fixed', name: 'Fixed', avatar: null, status: 'working', sessionId: null, sessionName: null }])
    await pass(DEBOUNCE_MS)
    t.sync.showFixture(null)
    await pass(DEBOUNCE_MS)
    expect(t.sent()).toEqual([['fixed'], ['real']])
  })
})
