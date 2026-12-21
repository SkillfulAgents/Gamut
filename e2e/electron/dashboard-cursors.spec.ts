import { chromium, expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The page's half of shared cursors in the desktop app, where the dashboard
 * frame is another origin than the app window: the injected inspector says
 * where the pointer is, calls a held press a "look here" and scrolls to an
 * element, all by messages, because the app cannot read the frame.
 *
 * Cursors are shared only between signed-in people, and this app has one
 * person and no accounts (the desktop app has them only on a cloud workspace).
 * So the app itself shares nothing here, which the spec checks first, and then
 * the spec says what the app would (`pointer: true`), from the app's window.
 * Two people's cursors end to end are `e2e/auth/specs/collaboration-dashboard-cursors.spec.ts`.
 */

const DASHBOARD_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Q3 Revenue</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 32px; background: #f8fafc; color: #0f172a; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
    .card { background: white; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; }
    .value { font-size: 28px; font-weight: 600; }
    .tall { height: 2400px; }
  </style>
</head>
<body>
  <h1>Q3 revenue by region</h1>
  <main class="grid">
    <div class="card" id="emea"><h2>EMEA</h2><span class="value" data-testid="emea-value">$1.2M</span></div>
    <div class="card" id="apac"><h2>APAC</h2><button id="recount" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Recount</button></div>
  </main>
  <div class="tall"></div>
  <div id="notes">Notes at the bottom of the page</div>
</body>
</html>`

const dataDir = () => {
  const dir = process.env.SUPERAGENT_DATA_DIR
  if (!dir) throw new Error('SUPERAGENT_DATA_DIR is required (playwright.electron.config.ts sets it)')
  return dir
}

/** A dashboard the mock container reports as running and serves as-is. */
function seedDashboard(agentSlug: string) {
  const dashboardDir = path.join(dataDir(), 'agents', agentSlug, 'workspace', 'artifacts', 'revenue')
  fs.mkdirSync(dashboardDir, { recursive: true })
  fs.writeFileSync(path.join(dashboardDir, 'package.json'), JSON.stringify({ name: 'Q3 Revenue', version: '1.0.0' }))
  fs.writeFileSync(path.join(dashboardDir, 'index.html'), DASHBOARD_HTML)
}

interface FrameMessage { type: string; origin: string; data: Record<string, unknown> }
type WithMessages = { __frameMessages: FrameMessage[] }

test('in the desktop app a cross-origin dashboard page says where the pointer is, only to an app that shares cursors', async ({ playwright }) => {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.E2E_ELECTRON_DEBUG_PORT ?? '47993'}`)
  try {
    // DevTools and the hidden quick-dispatch window are also CDP pages.
    const mainWindow = () => browser.contexts()[0].pages().find((candidate) => /^https?:\/\/[^/]+\/(?:index\.html)?(?:#|$)/.test(candidate.url()))
    await expect.poll(() => !!mainWindow(), { timeout: 15_000 }).toBe(true)
    const page = mainWindow()!
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(page.getByTestId('app-sidebar')).toBeVisible({ timeout: 60_000 })
    expect(await page.evaluate(() => navigator.userAgent)).toContain('Electron/')

    // Every protocol message the frame posts to the app, with the origin it came from.
    await page.evaluate(() => {
      const seen: FrameMessage[] = []
      ;(window as unknown as WithMessages).__frameMessages = seen
      window.addEventListener('message', (event) => {
        const data = event.data as { type?: unknown } | null
        if (typeof data?.type === 'string' && data.type.startsWith('gamut:dashboard-')) seen.push({ type: data.type, origin: event.origin, data: data as Record<string, unknown> })
      })
    })
    const frameMessages = (type: string) => page.evaluate(
      (wanted) => (window as unknown as WithMessages).__frameMessages.filter((message) => message.type === wanted),
      type,
    )

    const apiUrl = await page.evaluate(() => window.electronAPI!.getApiUrl())
    const api = await playwright.request.newContext({ baseURL: apiUrl })
    const created = await api.post('/api/agents', { data: { name: `cursors-electron-${Date.now()}` } })
    expect(created.ok()).toBeTruthy()
    const { slug: agentSlug } = await created.json() as { slug: string }
    seedDashboard(agentSlug)
    await api.post(`/api/agents/${agentSlug}/start`)
    await api.dispose()

    const dashboardUrl = new URL(page.url())
    dashboardUrl.hash = `/agents/${agentSlug}/dashboards/revenue`
    await page.goto(dashboardUrl.href)
    const frame = page.frameLocator('iframe')
    const value = frame.getByTestId('emea-value')
    await expect(value).toBeVisible({ timeout: 30_000 })

    // The point of this spec: the frame is another origin, and the app cannot read it.
    const appOrigin = new URL(page.url()).origin
    const frameUrl = page.frames().find((candidate) => candidate.url().includes('/artifacts/revenue'))?.url()
    if (!frameUrl) throw new Error('no dashboard frame')
    const frameOrigin = new URL(frameUrl).origin
    expect(frameOrigin).not.toBe(appOrigin)
    expect(await page.evaluate(() => document.querySelector('iframe')?.contentDocument ?? null)).toBeNull()

    const box = async (locator: typeof value) => {
      const found = await locator.boundingBox()
      if (!found) throw new Error('the element has no box')
      return found
    }
    const moveOnto = async (locator: typeof value, fx: number, fy: number) => {
      const at = await box(locator)
      await page.mouse.move(at.x + at.width * fx - 3, at.y + at.height * fy - 3)
      await page.mouse.move(at.x + at.width * fx, at.y + at.height * fy)
    }

    // One person, no accounts: the app shares no cursors, so there is no switch for them and the page
    // says nothing of the pointer. The right-click after the move shows the page was listening to the app.
    await expect(page.getByTestId('dashboard-show-menu')).toHaveCount(0)
    await moveOnto(value, 0.5, 0.5)
    await value.click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: 'Comment here…' })).toBeVisible()
    expect(await frameMessages('gamut:dashboard-pointer')).toEqual([])
    await page.keyboard.press('Escape')

    // What the app says once cursors are shared, from the app's own window.
    await page.evaluate(() => {
      const dashboard = document.querySelector('iframe')!
      dashboard.contentWindow!.postMessage({ type: 'gamut:dashboard-host-features', comments: true, anchors: false, pointer: true }, new URL(dashboard.src).origin)
    })

    // The pointer: the innermost element under it and a point inside that element's box.
    await moveOnto(value, 0.25, 0.75)
    await expect.poll(async () => (await frameMessages('gamut:dashboard-pointer')).length, { timeout: 10_000 }).toBeGreaterThan(0)
    await expect.poll(async () => {
      const at = (await frameMessages('gamut:dashboard-pointer')).at(-1)?.data.at as { anchor: { selector: string; fx: number; fy: number }; url: string } | null
      return at && { selector: at.anchor.selector, fx: Math.round(at.anchor.fx * 20) / 20, fy: Math.round(at.anchor.fy * 20) / 20, url: at.url }
    }, { timeout: 10_000 }).toEqual({ selector: '[data-testid="emea-value"]', fx: 0.25, fy: 0.75, url: frameUrl })
    expect(new Set((await frameMessages('gamut:dashboard-pointer')).map((message) => message.origin))).toEqual(new Set([frameOrigin]))

    // A held press is a "look here". The page is left as it was: the press is still a click when it ends.
    const recount = frame.locator('#recount')
    await moveOnto(recount, 0.5, 0.5)
    await page.mouse.down()
    await expect.poll(async () => (await frameMessages('gamut:dashboard-look')).map((message) => [message.origin, (message.data.anchor as { selector: string }).selector]), { timeout: 10_000 })
      .toEqual([[frameOrigin, '#recount']])
    await page.mouse.up()
    await expect(recount).toHaveAttribute('data-clicks', '1')

    // The pointer leaves the dashboard for the app around it.
    await page.mouse.move(5, 5)
    await expect.poll(async () => (await frameMessages('gamut:dashboard-pointer')).at(-1)?.data.at, { timeout: 10_000 }).toBeNull()

    // The app asks the page to bring an element into view (a teammate pointing below the fold).
    const scrolled = () => frame.locator('body').evaluate(() => window.scrollY)
    expect(await scrolled()).toBe(0)
    await page.evaluate(() => {
      const dashboard = document.querySelector('iframe')!
      dashboard.contentWindow!.postMessage({ type: 'gamut:dashboard-scroll-to', selector: '#notes' }, new URL(dashboard.src).origin)
    })
    await expect.poll(scrolled, { timeout: 10_000 }).toBeGreaterThan(1000)
  } finally {
    await browser.close()
  }
})
