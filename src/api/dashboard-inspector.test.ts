// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DASHBOARD_CONTEXT_MENU_TYPE,
  DASHBOARD_HOST_FEATURES_TYPE,
  DASHBOARD_INSPECT_REQUEST_TYPE,
  DASHBOARD_INSPECT_RESULT_TYPE,
  DASHBOARD_LAYOUT_CHANGED_TYPE,
  DASHBOARD_POINTER_DOWN_TYPE,
  DASHBOARD_LOCATE_REQUEST_TYPE,
  DASHBOARD_LOCATE_RESULT_TYPE,
  DASHBOARD_LOG_CAPACITY,
  DASHBOARD_SELECTOR_MAX,
  dashboardInspectResultSchema,
  dashboardLocateResultSchema,
} from '@shared/lib/dashboard-inspect-schema'
import { getDashboardInspectorJs } from './dashboard-inspector'

type Listener = (event: Record<string, unknown>) => void

const ELECTRON_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Gamut/0.6.3 Chrome/140.0.0.0 Electron/45.0.0 Safari/537.36'
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

/** A request whose outcome the test plays out: `finish(status)` or `abort()`, then loadend. */
class FakeXhr {
  static last: FakeXhr | null = null
  status = 0
  statusText = ''
  readyState = 1
  private handlers: Record<string, Array<() => void>> = {}
  open(_method: string, _url: string) { FakeXhr.last = this }
  send() {}
  addEventListener(type: string, handler: () => void) { (this.handlers[type] ??= []).push(handler) }
  emit(type: string) { this.handlers[type]?.forEach((handler) => handler()) }
  finish(status: number, statusText = '') { this.status = status; this.statusText = statusText; this.readyState = 4; this.emit('loadend') }
  abort() { this.readyState = 4; this.emit('abort'); this.emit('loadend') }
}

/** The inspector run against a stand-in window inside a parent frame, over jsdom's document. */
function harness(options: { fetch?: (...args: unknown[]) => Promise<unknown>; userAgent?: string } = {}) {
  const listeners: Record<string, Listener[]> = {}
  const posted: Array<{ message: Record<string, unknown>; target: string }> = []
  const parent = { postMessage: (message: Record<string, unknown>, target: string) => posted.push({ message, target }) }
  const original = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const fakeConsole = { ...original }
  const win: Record<string, unknown> = {
    parent,
    addEventListener: (type: string, listener: Listener) => { (listeners[type] ??= []).push(listener) },
    removeEventListener: (type: string, listener: Listener) => { listeners[type] = (listeners[type] ?? []).filter((l) => l !== listener) },
    fetch: options.fetch,
    XMLHttpRequest: FakeXhr,
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 120,
    devicePixelRatio: 2,
    getSelection: () => document.getSelection(),
    __GAMUT_DASHBOARD__: { basePath: '/api/agents/a/artifacts/d/' },
  }
  const location = { href: 'http://localhost:47891/api/agents/a/artifacts/d/#/q3', origin: 'http://localhost:47891' }
  const navigator = { userAgent: options.userAgent ?? ELECTRON_UA }
  new Function('window', 'document', 'console', 'location', 'navigator', 'XMLHttpRequest', getDashboardInspectorJs())(
    win, document, fakeConsole, location, navigator, FakeXhr,
  )
  const fire = (type: string, event: Record<string, unknown>) => [...(listeners[type] ?? [])].forEach((listener) => listener(event))
  const ask = (point?: { x: number; y: number }, origin = 'null', source: unknown = parent) =>
    fire('message', { source, origin, data: { type: DASHBOARD_INSPECT_REQUEST_TYPE, id: 'r1', ...(point ? { point } : {}) } })
  const announce = (comments: boolean, origin = 'null') =>
    fire('message', { source: parent, origin, data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments } })
  const lastSnapshot = () => dashboardInspectResultSchema.parse(posted.at(-1)?.message).snapshot
  return { win, console: fakeConsole, original, posted, fire, ask, announce, lastSnapshot, parent }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('dashboard inspector', () => {
  it('keeps console lines and still prints them', () => {
    const h = harness()
    h.console.error('boom', { code: 7 }, new Error('bad'))
    h.console.log('hello')
    expect(h.original.error).toHaveBeenCalledWith('boom', { code: 7 }, expect.any(Error))
    h.ask()
    const { logs } = h.lastSnapshot()
    expect(logs.map((entry) => [entry.level, entry.text.split('\n')[0]])).toEqual([
      ['error', 'boom {"code":7} Error: bad'],
      ['log', 'hello'],
    ])
  })

  it('serializes a huge object as a summary instead of all of it', () => {
    const h = harness()
    h.console.log(Array.from({ length: 5000 }, (_, i) => i))
    h.ask()
    expect(h.lastSnapshot().logs[0].text).toBe('Array(5000) (too large to show)')
  })

  it('keeps uncaught errors, rejections and failed assets', () => {
    const h = harness()
    h.fire('error', { target: h.win, message: 'Uncaught oops', filename: 'app.js', lineno: 3, colno: 9 })
    h.fire('unhandledrejection', { reason: new Error('nope') })
    const img = document.createElement('img')
    img.setAttribute('src', '/missing.png')
    h.fire('error', { target: img })
    h.ask()
    const texts = h.lastSnapshot().logs.map((entry) => `${entry.level}: ${entry.text.split('\n')[0]}`)
    expect(texts).toEqual([
      'error: Uncaught oops (app.js:3:9)',
      'error: Unhandled promise rejection: Error: nope',
      expect.stringMatching(/^resource: Failed to load <img> .*\/missing\.png$/),
    ])
  })

  it('keeps requests that failed or answered with an error', async () => {
    const responses = [{ status: 500, statusText: 'Server Error' }, { status: 200, statusText: 'OK' }]
    const h = harness({
      fetch: vi.fn(async (url: unknown) => {
        if (url === '/down') throw new TypeError('Failed to fetch')
        return responses.shift()
      }),
    })
    const fetch = h.win.fetch as (url: string, init?: { method?: string }) => Promise<unknown>
    await fetch('/api/data', { method: 'POST' })
    await fetch('/api/ok')
    await expect(fetch('/down')).rejects.toThrow('Failed to fetch')
    h.ask()
    expect(h.lastSnapshot().logs.map((entry) => entry.text)).toEqual([
      'POST /api/data -> 500 Server Error',
      'GET /down failed: Failed to fetch',
    ])
  })

  it('drops the oldest entries past its capacity and counts them', () => {
    const h = harness()
    for (let i = 0; i < DASHBOARD_LOG_CAPACITY + 5; i++) h.console.log(`line ${i}`)
    h.ask()
    const snapshot = h.lastSnapshot()
    expect(snapshot.logs).toHaveLength(DASHBOARD_LOG_CAPACITY)
    expect(snapshot.logs[0].text).toBe('line 5')
    expect(snapshot.droppedLogs).toBe(5)
  })

  it('answers the app with the page and what sits under the point', () => {
    document.body.innerHTML = '<main><div class="card revenue"><h2>Revenue this quarter</h2><span id="total">12</span></div></main>'
    const total = document.getElementById('total')!
    document.elementFromPoint = vi.fn(() => total)
    const h = harness()
    h.ask({ x: 40, y: 50 })

    expect(h.posted).toHaveLength(1)
    expect(h.posted[0].target).toBe('*')
    expect(h.posted[0].message).toMatchObject({ type: DASHBOARD_INSPECT_RESULT_TYPE, id: 'r1' })
    const snapshot = h.lastSnapshot()
    expect(snapshot).toMatchObject({
      url: 'http://localhost:47891/api/agents/a/artifacts/d/#/q3',
      basePath: '/api/agents/a/artifacts/d/',
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 120 },
      devicePixelRatio: 2,
    })
    expect(document.elementFromPoint).toHaveBeenCalledWith(40, 50)
    expect(snapshot.element).toMatchObject({
      tag: 'span#total',
      path: 'main > div.card.revenue > span#total',
      text: '12',
      context: 'Revenue this quarter12',
    })
  })

  it('answers the app at its origin: the same origin anywhere, file:// (including its opaque origin) or localhost only inside the desktop app', () => {
    const desktop = harness()
    desktop.ask(undefined, 'http://localhost:47891')
    expect(desktop.posted.at(-1)?.target).toBe('http://localhost:47891')
    desktop.ask(undefined, 'http://localhost:5173')
    expect(desktop.posted.at(-1)?.target).toBe('http://localhost:5173')
    desktop.ask(undefined, 'file://')
    expect(desktop.posted.at(-1)?.target).toBe('*')
    desktop.ask(undefined, 'null')
    expect(desktop.posted.at(-1)?.target).toBe('*')
    expect(desktop.posted).toHaveLength(4)

    desktop.ask(undefined, 'https://evil.example')
    desktop.ask(undefined, 'file://', { postMessage: vi.fn() })
    desktop.ask(undefined, 'null', { postMessage: vi.fn() })
    expect(desktop.posted).toHaveLength(4)

    // In a browser, a downloaded HTML file or another local dev server framing the dashboard gets nothing.
    const browser = harness({ userAgent: CHROME_UA })
    browser.ask(undefined, 'file://')
    browser.ask(undefined, 'null')
    browser.ask(undefined, 'http://localhost:5173')
    expect(browser.posted).toHaveLength(0)
    browser.ask(undefined, 'http://localhost:47891')
    expect(browser.posted).toHaveLength(1)
  })

  it('keeps failed and erroring XHRs, but not ones the page aborted', () => {
    const h = harness()
    const request = (url: string) => {
      const xhr = new (h.win.XMLHttpRequest as typeof FakeXhr)()
      xhr.open('GET', url)
      xhr.send()
      return xhr
    }
    request('/api/missing').finish(404, 'Not Found')
    request('/api/ok').finish(200, 'OK')
    request('/api/search?q=a').abort()
    request('/api/down').finish(0)
    h.ask()
    expect(h.lastSnapshot().logs.map((entry) => entry.text)).toEqual([
      'GET /api/missing -> 404 Not Found',
      'GET /api/down failed',
    ])
  })

  it('counts every entry by level, including ones that fell off the kept log', () => {
    const h = harness()
    for (let i = 0; i < 5; i++) h.console.error(`early ${i}`)
    for (let i = 0; i < DASHBOARD_LOG_CAPACITY; i++) h.console.log(`line ${i}`)
    h.ask()
    const snapshot = h.lastSnapshot()
    expect(snapshot.logs.some((entry) => entry.level === 'error')).toBe(false)
    expect(snapshot.counts).toEqual({ error: 5, log: DASHBOARD_LOG_CAPACITY })
  })

  it('hands a right-click to the app only once the app says it takes comments', () => {
    const h = harness()
    const plain = document.createElement('div')
    document.body.appendChild(plain)
    const rightClick = (target: Element, extra: Record<string, unknown> = {}) => {
      const event = { target, clientX: 30, clientY: 40, shiftKey: false, defaultPrevented: false, preventDefault: vi.fn(), ...extra }
      h.fire('contextmenu', event)
      return event
    }

    expect(rightClick(plain).preventDefault).not.toHaveBeenCalled()
    expect(h.posted).toHaveLength(0)

    h.announce(true)
    expect(rightClick(plain).preventDefault).toHaveBeenCalled()
    expect(h.posted.at(-1)).toEqual({ message: { type: DASHBOARD_CONTEXT_MENU_TYPE, x: 30, y: 40 }, target: '*' })

    // The page's own menu, a text field, and Shift keep the native menu.
    const input = document.createElement('input')
    document.body.appendChild(input)
    expect(rightClick(input).preventDefault).not.toHaveBeenCalled()
    expect(rightClick(plain, { shiftKey: true }).preventDefault).not.toHaveBeenCalled()
    expect(rightClick(plain, { defaultPrevented: true }).preventDefault).not.toHaveBeenCalled()
    expect(h.posted).toHaveLength(1)

    h.announce(false)
    expect(rightClick(plain).preventDefault).not.toHaveBeenCalled()
    expect(h.posted).toHaveLength(1)
  })

  it('lets the page\'s own window-level contextmenu handler run first and keep its menu', () => {
    const h = harness()
    const plain = document.createElement('div')
    document.body.appendChild(plain)
    // Added by the page's script, after the inspector loaded and before the app announced itself.
    const addListener = h.win.addEventListener as (type: string, listener: Listener) => void
    addListener('contextmenu', (event) => {
      event.defaultPrevented = true
      ;(event.preventDefault as () => void)()
    })
    h.announce(true)

    const event = { target: plain, clientX: 1, clientY: 2, shiftKey: false, defaultPrevented: false, preventDefault: vi.fn() }
    h.fire('contextmenu', event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(h.posted).toHaveLength(0)
  })

  describe('anchors', () => {
    /** jsdom lays nothing out: give an element the box a browser would. */
    function boxed<T extends Element>(el: T, box: { left: number; top: number; width: number; height: number }): T {
      el.getBoundingClientRect = () => ({ ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box }) as DOMRect
      return el
    }
    function selectorAt(h: ReturnType<typeof harness>, el: Element): string | undefined {
      document.elementFromPoint = vi.fn(() => el)
      h.ask({ x: 1, y: 1 })
      return h.lastSnapshot().element?.selector
    }
    const locate = (h: ReturnType<typeof harness>, anchors: unknown, origin = 'null', source: unknown = h.parent) =>
      h.fire('message', { source, origin, data: { type: DASHBOARD_LOCATE_REQUEST_TYPE, id: 'l1', anchors } })
    const lastLocated = (h: ReturnType<typeof harness>) => dashboardLocateResultSchema.parse(h.posted.at(-1)?.message)

    it('names an element so that the name finds the same element again', () => {
      document.body.innerHTML = `
        <main>
          <section id="kpis"><div class="card"><span>Bookings</span><strong>$1.2M</strong></div><div class="card"><strong>$3.4M</strong></div></section>
          <section><ul><li>One</li><li data-testid="row-two">Two <b>bold</b></li></ul></section>
        </main>`
      const h = harness()
      for (const el of [...document.body.querySelectorAll('*')]) {
        const selector = selectorAt(h, el)
        expect(selector, el.outerHTML).toBeTruthy()
        expect(document.querySelector(selector!)).toBe(el)
      }
      // From the nearest stable name down, by position among siblings.
      expect(selectorAt(h, document.querySelectorAll('strong')[1])).toBe('#kpis > div:nth-child(2) > strong:nth-child(1)')
      expect(selectorAt(h, document.querySelector('b')!)).toBe('[data-testid="row-two"] > b:nth-child(1)')
      expect(selectorAt(h, document.querySelector('main')!)).toBe('body > main:nth-child(1)')
    })

    it('does not trust an id or test id that is repeated or not a plain name', () => {
      document.body.innerHTML = '<div id="dup"><p>a</p></div><div id="dup"><p>b</p></div><div id="a b"><p>c</p></div><div data-testid=\'q"x\'><p>d</p></div>'
      const h = harness()
      const paragraphs = [...document.querySelectorAll('p')]
      const selectors = paragraphs.map((p) => selectorAt(h, p))
      expect(selectors).toEqual([
        'body > div:nth-child(1) > p:nth-child(1)',
        'body > div:nth-child(2) > p:nth-child(1)',
        'body > div:nth-child(3) > p:nth-child(1)',
        'body > div:nth-child(4) > p:nth-child(1)',
      ])
      selectors.forEach((selector, i) => expect(document.querySelector(selector!)).toBe(paragraphs[i]))
    })

    it('gives no selector to an element too deep to name', () => {
      let deepest: Element = document.body
      for (let i = 0; i < DASHBOARD_SELECTOR_MAX / 10; i++) deepest = deepest.appendChild(document.createElement('div'))
      expect(selectorAt(harness(), deepest)).toBeUndefined()
    })

    it('locates anchors: a box for one on screen, out of view for a scrolled one, nothing for a missing or hidden one', () => {
      document.body.innerHTML = '<div id="seen"></div><div id="below"></div><div id="hidden"></div>'
      boxed(document.getElementById('seen')!, { left: 100, top: 50, width: 200, height: 100 })
      boxed(document.getElementById('below')!, { left: 100, top: 900, width: 200, height: 100 })
      boxed(document.getElementById('hidden')!, { left: 0, top: 0, width: 0, height: 0 })
      const h = harness()
      locate(h, [
        { key: 'a', selector: '#seen', fx: 0.5, fy: 0.5 },
        { key: 'b', selector: '#below', fx: 0.5, fy: 0.5 },
        { key: 'c', selector: '#hidden', fx: 0.5, fy: 0.5 },
        { key: 'd', selector: '#gone', fx: 0.5, fy: 0.5 },
        { key: 'e', selector: 'not a [selector', fx: 0, fy: 0 },
        { key: 'f', selector: '#seen' },
        'junk',
      ])
      const result = lastLocated(h)
      expect(result).toMatchObject({ type: DASHBOARD_LOCATE_RESULT_TYPE, id: 'l1', basePath: '/api/agents/a/artifacts/d/' })
      expect(result.url).toBe('http://localhost:47891/api/agents/a/artifacts/d/#/q3')
      expect(result.located).toEqual([
        { key: 'a', rect: { x: 100, y: 50, width: 200, height: 100 }, inView: true },
        { key: 'b', rect: { x: 100, y: 900, width: 200, height: 100 }, inView: false },
      ])
    })

    it('answers a locate request only from its own trusted parent', () => {
      document.body.innerHTML = '<div id="seen"></div>'
      boxed(document.getElementById('seen')!, { left: 1, top: 1, width: 10, height: 10 })
      const anchors = [{ key: 'a', selector: '#seen', fx: 0, fy: 0 }]
      const h = harness()
      locate(h, anchors, 'https://evil.example')
      locate(h, anchors, 'null', { postMessage: vi.fn() })
      expect(h.posted).toHaveLength(0)
      // A browser is not the desktop app: only the dashboard's own origin is the app there.
      const web = harness({ userAgent: CHROME_UA })
      locate(web, anchors, 'null')
      expect(web.posted).toHaveLength(0)
      locate(web, anchors, 'http://localhost:47891')
      expect(web.posted.at(-1)?.target).toBe('http://localhost:47891')
    })

    it('says that someone pressed in the page, and nothing about where, only to an app that draws at anchors', () => {
      const h = harness({ userAgent: CHROME_UA })
      h.fire('pointerdown', { clientX: 40, clientY: 50 })
      expect(h.posted).toHaveLength(0)
      h.fire('message', { source: h.parent, origin: 'https://evil.example', data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: false, anchors: true } })
      h.fire('pointerdown', { clientX: 40, clientY: 50 })
      expect(h.posted).toHaveLength(0)

      h.fire('message', { source: h.parent, origin: 'http://localhost:47891', data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: false, anchors: true } })
      h.fire('pointerdown', { clientX: 40, clientY: 50 })
      expect(h.posted).toEqual([{ message: { type: DASHBOARD_POINTER_DOWN_TYPE }, target: 'http://localhost:47891' }])

      h.fire('message', { source: h.parent, origin: 'http://localhost:47891', data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: false, anchors: false } })
      h.fire('pointerdown', { clientX: 40, clientY: 50 })
      expect(h.posted).toHaveLength(1)
    })

    it('says the layout changed only to an app that draws at anchors, and not more often than the interval', () => {
      vi.useFakeTimers()
      try {
        const h = harness({ userAgent: CHROME_UA })
        h.fire('scroll', {})
        expect(h.posted).toHaveLength(0)

        // An untrusted origin cannot turn it on.
        h.fire('message', { source: h.parent, origin: 'https://evil.example', data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: false, anchors: true } })
        h.fire('scroll', {})
        expect(h.posted).toHaveLength(0)

        h.fire('message', { source: h.parent, origin: 'http://localhost:47891', data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: false, anchors: true } })
        h.fire('scroll', {})
        h.fire('scroll', {})
        h.fire('resize', {})
        expect(h.posted).toEqual([{ message: { type: DASHBOARD_LAYOUT_CHANGED_TYPE }, target: 'http://localhost:47891' }])
        // The changes that arrived meanwhile are told once, after the interval.
        vi.advanceTimersByTime(100)
        expect(h.posted).toHaveLength(2)
        vi.advanceTimersByTime(1000)
        expect(h.posted).toHaveLength(2)

        h.fire('message', { source: h.parent, origin: 'http://localhost:47891', data: { type: DASHBOARD_HOST_FEATURES_TYPE, comments: false, anchors: false } })
        h.fire('scroll', {})
        expect(h.posted).toHaveLength(2)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
