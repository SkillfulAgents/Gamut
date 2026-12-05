import { describe, expect, it, vi } from 'vitest'
import { BrowserWatch, CLOSED_WITH_BROWSER_MS } from './browser-watch'
import type { CdpConnection, CdpEvent } from './login-cdp'

/** A browser-level connection as the watch uses it: events in, calls out, a close from either end. */
class FakeConnection {
  readonly sent: string[] = []
  isClosed = false
  answering = true
  private readonly listeners = new Set<(event: CdpEvent) => void>()
  private readonly closeListeners = new Set<() => void>()

  constructor(private readonly announce: CdpEvent[] = []) {}

  onEvent(listener: (event: CdpEvent) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  onClose(listener: () => void) {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  async send(method: string): Promise<unknown> {
    if (this.isClosed) throw new Error(`${method}: CDP connection closed`)
    this.sent.push(method)
    if (!this.answering) throw new Error(`${method}: timed out`)
    // Discovery announces the pages open now before it answers.
    if (method === 'Target.setDiscoverTargets') for (const event of this.announce) this.emit(event)
    return {}
  }

  emit(event: CdpEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  /** The other end went away. */
  drop(): void {
    this.isClosed = true
    const listeners = [...this.closeListeners]
    this.closeListeners.clear()
    for (const listener of listeners) listener()
  }

  close(): void {
    if (this.isClosed) return
    this.drop()
  }
}

const page = (targetId: string, url: string, title = '') => ({ targetId, type: 'page', url, title })
const created = (targetId: string, url: string, title = ''): CdpEvent => ({ method: 'Target.targetCreated', params: { targetInfo: page(targetId, url, title) }, sessionId: undefined })
const changed = (targetId: string, url: string, title = ''): CdpEvent => ({ method: 'Target.targetInfoChanged', params: { targetInfo: page(targetId, url, title) }, sessionId: undefined })
const destroyed = (targetId: string): CdpEvent => ({ method: 'Target.targetDestroyed', params: { targetId }, sessionId: undefined })

function setup(announce: CdpEvent[] = [], options: { ignore?: (id: string) => boolean } = {}) {
  let now = 1_000_000
  const connections: FakeConnection[] = []
  let nextAnnounce = announce
  let refuse = false
  const onDrop = vi.fn()
  const watch = new BrowserWatch({
    connectBrowser: async () => {
      if (refuse) throw new Error('Could not connect to the browser')
      const connection = new FakeConnection(nextAnnounce)
      connections.push(connection)
      return connection as unknown as CdpConnection
    },
    onDrop,
    ignore: options.ignore,
    now: () => now,
  })
  return {
    watch,
    onDrop,
    connection: () => connections[connections.length - 1],
    advance: (ms: number) => { now += ms },
    announceOnNextConnect: (events: CdpEvent[]) => { nextAnnounce = events },
    refuseConnections: () => { refuse = true },
    acceptConnections: () => { refuse = false },
  }
}

describe('BrowserWatch', () => {
  it('follows the pages the browser has, in the order they opened, as they navigate', async () => {
    const { watch, connection } = setup([created('A', 'https://a.example/', 'A'), created('B', 'https://b.example/')])
    await watch.start()

    connection().emit(changed('B', 'https://b.example/next', 'Next'))
    connection().emit({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'W', type: 'service_worker', url: 'https://a.example/sw.js' } }, sessionId: undefined })
    connection().emit(created('C', 'https://c.example/'))

    expect(watch.openPages()).toEqual([
      { targetId: 'A', url: 'https://a.example/', title: 'A' },
      { targetId: 'B', url: 'https://b.example/next', title: 'Next' },
      { targetId: 'C', url: 'https://c.example/', title: '' },
    ])
    expect(connection().sent).toEqual(['Target.setDiscoverTargets'])
  })

  it('leaves out pages it is told to ignore, and events of attached sessions', async () => {
    const { watch, connection } = setup([created('A', 'https://a.example/'), created('stub', 'https://site.example/')], { ignore: (id) => id === 'stub' })
    await watch.start()
    connection().emit({ ...changed('A', 'https://elsewhere.example/'), sessionId: 'child' })

    expect(watch.openPages().map(p => [p.targetId, p.url])).toEqual([['A', 'https://a.example/']])
  })

  it('drops a page the browser closed while it runs on', async () => {
    const { watch, connection } = setup([created('A', 'https://a.example/'), created('B', 'https://b.example/')])
    await watch.start()
    connection().emit(destroyed('B'))

    expect(watch.openPages().map(p => p.targetId)).toEqual(['A'])
    expect(watch.dropped).toBe(false)
  })

  it('keeps the pages a browser closed on its way down, and reports the drop once', async () => {
    const { watch, onDrop, connection, advance } = setup([created('A', 'https://a.example/'), created('B', 'https://b.example/'), created('C', 'https://c.example/')])
    await watch.start()

    // Closed by the person long before: gone for good.
    connection().emit(destroyed('C'))
    advance(CLOSED_WITH_BROWSER_MS + 5_000)
    // A browser shutting down closes its pages one by one, then its socket goes.
    connection().emit(destroyed('A'))
    advance(300)
    connection().emit(destroyed('B'))
    advance(100)
    connection().drop()

    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(watch.dropped).toBe(true)
    expect(watch.connected).toBe(false)
    expect(watch.openPages().map(p => p.targetId)).toEqual(['A', 'B'])
  })

  it('reports no drop for a connection it closed itself', async () => {
    const { watch, onDrop, connection } = setup([created('A', 'https://a.example/')])
    await watch.start()
    const first = connection()
    watch.stop()

    expect(first.isClosed).toBe(true)
    expect(onDrop).not.toHaveBeenCalled()
    expect(await watch.reconnect()).toBe(false)
  })

  it('reads the pages afresh from a connection that comes back', async () => {
    const { watch, connection, announceOnNextConnect } = setup([created('A', 'https://a.example/')])
    await watch.start()
    connection().drop()
    announceOnNextConnect([created('A', 'https://a.example/moved'), created('D', 'https://d.example/')])

    expect(await watch.reconnect()).toBe(true)
    expect(watch.dropped).toBe(false)
    expect(watch.connected).toBe(true)
    expect(watch.openPages().map(p => p.url)).toEqual(['https://a.example/moved', 'https://d.example/'])
  })

  it('keeps the last pages when the browser cannot be reached again', async () => {
    const { watch, connection, refuseConnections } = setup([created('A', 'https://a.example/')])
    await watch.start()
    connection().drop()
    refuseConnections()

    expect(await watch.reconnect()).toBe(false)
    expect(watch.openPages().map(p => p.targetId)).toEqual(['A'])
  })

  it('takes a connection that stops answering for a dropped one', async () => {
    const { watch, onDrop, connection } = setup([created('A', 'https://a.example/')])
    await watch.start()
    expect(await watch.answers()).toBe(true)

    connection().answering = false
    expect(await watch.answers()).toBe(false)
    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(connection().isClosed).toBe(true)
    // Its own close of the silent socket is not a second drop.
    expect(watch.openPages().map(p => p.targetId)).toEqual(['A'])
  })

  it('fails to start when the browser refuses discovery, and closes what it opened', async () => {
    const { watch, connection } = setup()
    const start = watch.start()
    connection().answering = false
    await expect(start).rejects.toThrow()
    expect(connection().isClosed).toBe(true)
    expect(watch.connected).toBe(false)
  })
})

describe('BrowserWatch riders', () => {
  it('hands a rider the connection it has, and each one it makes after', async () => {
    const { watch, connection } = setup([created('A', 'https://a.test/')])
    await watch.start()
    const handed: unknown[] = []
    watch.use((c) => handed.push(c))
    expect(handed).toEqual([connection()])

    connection().drop()
    await watch.reconnect()
    expect(handed).toHaveLength(2)
    expect(handed[1]).toBe(connection())
  })

  it('hands nothing on a connection that went, to a rider that left, or after it stops', async () => {
    const { watch, connection } = setup()
    await watch.start()
    connection().drop()
    const handed: unknown[] = []
    const leave = watch.use((c) => handed.push(c))
    expect(handed).toEqual([])

    await watch.reconnect()
    expect(handed).toHaveLength(1)
    leave()
    connection().drop()
    await watch.reconnect()
    expect(handed).toHaveLength(1)

    watch.use((c) => handed.push(c))
    watch.stop()
    expect(await watch.reconnect()).toBe(false)
    expect(handed).toHaveLength(2)
  })

  it("leaves a rider's subscriptions on the connection it shares", async () => {
    const { watch, connection } = setup()
    await watch.start()
    const events: string[] = []
    watch.use((c) => { c.onEvent((event) => events.push(event.method)) })
    connection().emit({ method: 'Browser.downloadWillBegin', params: {}, sessionId: undefined })
    expect(events).toEqual(['Browser.downloadWillBegin'])
    expect(watch.connected).toBe(true)
  })
})

describe('BrowserWatch.ensure', () => {
  it('connects when the start could not, at most once a backoff', async () => {
    const { watch, refuseConnections, acceptConnections, advance } = setup()
    refuseConnections()
    await expect(watch.start()).rejects.toThrow('Could not connect')
    await watch.ensure()
    expect(watch.connected).toBe(false)

    acceptConnections()
    await watch.ensure()
    expect(watch.connected).toBe(false)
    advance(30_000)
    const handed: unknown[] = []
    watch.use((c) => handed.push(c))
    await watch.ensure()
    expect(watch.connected).toBe(true)
    expect(handed).toHaveLength(1)
  })

  it('leaves a dropped connection to the check that follows a drop', async () => {
    const { watch, connection, onDrop } = setup()
    await watch.start()
    const first = connection()
    first.drop()
    expect(onDrop).toHaveBeenCalledTimes(1)
    await watch.ensure()
    expect(connection()).toBe(first)
    expect(watch.dropped).toBe(true)
  })

  it('connects again before the next action once a check left the dropped browser open', async () => {
    const { watch, connection, refuseConnections, acceptConnections, onDrop } = setup()
    await watch.start()
    const first = connection()
    refuseConnections()
    first.drop()
    expect(await watch.reconnect()).toBe(false)

    watch.rearm()
    expect(watch.dropped).toBe(false)
    acceptConnections()
    await watch.ensure()
    expect(watch.connected).toBe(true)
    expect(connection()).not.toBe(first)
    expect(onDrop).toHaveBeenCalledTimes(1)
  })

  it('leaves a connected or stopped watch as it is on rearm', async () => {
    const { watch, connection } = setup()
    await watch.start()
    const first = connection()
    watch.rearm()
    expect(watch.connected).toBe(true)
    expect(connection()).toBe(first)
    watch.stop()
    watch.rearm()
    await watch.ensure()
    expect(connection()).toBe(first)
  })
})
