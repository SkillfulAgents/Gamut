// Real-Chromium tests for the browser watch: a browser that dies (killed, as
// a provider ends a timed-out session) or shuts down is reported once, with
// the pages it had, and the download watcher hears downloads on the watch's
// own connection. Chromium is started directly, so the test can kill its
// process. Skipped when no Chromium is installed.
import { spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import { BrowserWatch } from './browser-watch'
import { DownloadWatcher } from './download-watcher'
import { CdpConnection } from './login-cdp'

function findChromium(): string | null {
  const candidates = [
    process.env.LOGIN_TEST_CHROMIUM,
    (() => { try { return chromium.executablePath() } catch { return undefined } })(),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  return candidates.find((candidate): candidate is string => !!candidate && fs.existsSync(candidate)) ?? null
}

const CHROMIUM = findChromium()

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (done(value) || Date.now() - started > timeoutMs) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe.skipIf(!CHROMIUM)('BrowserWatch against Chromium', () => {
  let server: http.Server
  let origin: string
  let chrome: ChildProcess | null = null
  let userDataDir = ''
  let browserWs = ''
  let watch: BrowserWatch | null = null

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/export') {
        res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="report.csv"' }).end('a,b')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>${req.url}</title>`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  async function launch(): Promise<void> {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-chromium-'))
    // In a process group of its own, so its helpers can be killed with it.
    chrome = spawn(CHROMIUM!, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank'], { stdio: 'ignore', detached: true })
    const portFile = path.join(userDataDir, 'DevToolsActivePort')
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    const [port, browserPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
    browserWs = `ws://127.0.0.1:${port}${browserPath}`
  }

  afterEach(async () => {
    watch?.stop()
    watch = null
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((resolve) => chrome!.once('exit', resolve))
      chrome.kill('SIGKILL')
      await exited
    }
    // Its helpers (GPU, network service) outlive a killed browser for a moment,
    // writing to the profile while it is removed.
    if (chrome?.pid) try { process.kill(-chrome.pid, 'SIGKILL') } catch { /* gone already */ }
    chrome = null
    if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  /** Open a page over a connection of its own, as an agent's instance would. */
  async function openPage(url: string): Promise<string> {
    const cdp = await CdpConnection.openBrowser(browserWs)
    try {
      return (await cdp.send<{ targetId: string }>('Target.createTarget', { url })).targetId
    } finally {
      cdp.close()
    }
  }

  function watchBrowser(onDrop: () => void): BrowserWatch {
    watch = new BrowserWatch({ connectBrowser: () => CdpConnection.openBrowser(browserWs), onDrop })
    return watch
  }

  it('reports a killed browser once, keeping the pages it had and where they had got to', async () => {
    await launch()
    const onDrop = vi.fn()
    const w = watchBrowser(onDrop)
    await w.start()
    const first = await openPage(`${origin}/inbox`)
    const second = await openPage(`${origin}/settings`)
    const urls = (pages: ReturnType<BrowserWatch['openPages']>) => pages.filter(p => p.targetId === first || p.targetId === second).map(p => p.url)
    // A page is listed as soon as it is created, with no address until its navigation commits.
    const both = [`${origin}/inbox`, `${origin}/settings`]
    expect(await until(() => urls(w.openPages()), (list) => list.join() === both.join())).toEqual(both)

    chrome!.kill('SIGKILL')
    await until(() => onDrop.mock.calls.length, (n) => n > 0)

    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(urls(w.openPages())).toEqual([`${origin}/inbox`, `${origin}/settings`])
    expect(await w.reconnect()).toBe(false)
  }, 30_000)

  it('keeps the pages of a browser that shut down on its own', async () => {
    await launch()
    const onDrop = vi.fn()
    const w = watchBrowser(onDrop)
    await w.start()
    const tab = await openPage(`${origin}/report`)
    await until(() => w.openPages(), (pages) => pages.some(p => p.targetId === tab && p.url.endsWith('/report')))

    const cdp = await CdpConnection.openBrowser(browserWs)
    await cdp.send('Browser.close').catch(() => {})
    cdp.close()
    await until(() => onDrop.mock.calls.length, (n) => n > 0)

    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(w.openPages().map(p => p.url)).toContain(`${origin}/report`)
  }, 30_000)

  it('forgets a page closed while the browser runs on, and reports nothing for its own stop', async () => {
    await launch()
    const onDrop = vi.fn()
    const w = watchBrowser(onDrop)
    await w.start()
    const kept = await openPage(`${origin}/kept`)
    const closed = await openPage(`${origin}/closed`)
    await until(() => w.openPages(), (pages) => pages.some(p => p.targetId === closed))

    const cdp = await CdpConnection.openBrowser(browserWs)
    await cdp.send('Target.closeTarget', { targetId: closed })
    cdp.close()
    const pages = await until(() => w.openPages(), (list) => !list.some(p => p.targetId === closed))

    expect(pages.some(p => p.targetId === closed)).toBe(false)
    expect(pages.some(p => p.targetId === kept)).toBe(true)
    w.stop()
    expect(onDrop).not.toHaveBeenCalled()
  }, 30_000)

  it('carries the download watcher: a download is heard and saved over the connection it watches on', async () => {
    await launch()
    const w = watchBrowser(() => {})
    await w.start()
    const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-downloads-'))
    const downloads = new DownloadWatcher({ link: w, downloadsDir })
    try {
      await downloads.ensure()
      const since = Date.now()
      await openPage(`${origin}/export`)
      // The page opens before its download begins: ask until it has been saved.
      const reports = await until(() => downloads.report(since, 2_000), (list) => list.some(r => r.saved))
      expect(reports).toEqual([{ suggestedFilename: 'report.csv', saved: { path: path.join(downloadsDir, 'report.csv'), size: 3 } }])
      expect(fs.readFileSync(path.join(downloadsDir, 'report.csv'), 'utf8')).toBe('a,b')

      // The watcher's close leaves the watch's connection, and the watch, as they were.
      await downloads.close()
      expect(w.connected).toBe(true)
      expect(await w.answers()).toBe(true)
    } finally {
      await downloads.close()
      fs.rmSync(downloadsDir, { recursive: true, force: true })
    }
  }, 30_000)
})
