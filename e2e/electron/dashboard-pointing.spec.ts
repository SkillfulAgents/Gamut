import { chromium, expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Dashboard pointing in the desktop app, where the dashboard frame is another
 * origin than the app window: everything the app draws at an element has to
 * come through the injected inspector's messages (locate request / result,
 * layout-changed). The web spec (`e2e/specs/dashboard-comments.spec.ts`) runs
 * the same flow where the frame shares the app's origin.
 */

// The web spec's dashboard, plus a tall block so the page can scroll.
const DASHBOARD_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Q3 Revenue</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 32px; background: #f8fafc; color: #0f172a; }
    h1 { margin: 0 0 24px; font-size: 22px; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
    .card { background: white; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; }
    .card h2 { margin: 0 0 8px; font-size: 13px; color: #64748b; font-weight: 500; }
    .value { font-size: 28px; font-weight: 600; }
    .tall { height: 2400px; }
  </style>
</head>
<body>
  <h1>Q3 revenue by region</h1>
  <main class="grid">
    <div class="card" id="emea"><h2>EMEA</h2><span class="value" data-testid="emea-value">$1.2M</span></div>
    <div class="card" id="amer"><h2>Americas</h2><span class="value">$2.4M</span></div>
    <div class="card" id="apac"><h2>APAC</h2><span class="value">$0.9M</span></div>
  </main>
  <div class="tall"></div>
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

/**
 * The agent's own token for the host, as its container holds it: the mock
 * container runs no tools, so the test sends the event the mark tool would.
 */
function agentToken(agentSlug: string): string {
  const database = new DatabaseSync(path.join(dataDir(), 'superagent.db'), { readOnly: true })
  try {
    const row = database.prepare('select token from proxy_tokens where agent_slug = ?').get(agentSlug) as { token: string } | undefined
    if (!row) throw new Error(`no proxy token for ${agentSlug}`)
    return row.token
  } finally {
    database.close()
  }
}

interface FrameMessage { type: string; origin: string }
interface PaintState { visibility: string; frames: number; screenX: number; screenY: number }

test('the desktop app draws the agent and its mark at a cross-origin dashboard element, and follows the page as it moves', async ({ playwright }, testInfo) => {
  const shots = process.env.E2E_SCREENSHOT_DIR
  const shot = (name: string) => (shots ? path.join(shots, name) : testInfo.outputPath(name))
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.E2E_ELECTRON_DEBUG_PORT ?? '47993'}`)
  /** What the window and the server knew when an assertion failed. */
  let explain: (() => Promise<unknown>) | undefined
  try {
    // DevTools and the hidden quick-dispatch window are also CDP pages.
    const mainWindow = () => browser.contexts()[0].pages().find((candidate) => /^https?:\/\/[^/]+\/(?:index\.html)?(?:#|$)/.test(candidate.url()))
    await expect.poll(() => !!mainWindow(), { timeout: 15_000 }).toBe(true)
    const page = mainWindow()!
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(page.getByTestId('app-sidebar')).toBeVisible({ timeout: 60_000 })
    expect(await page.evaluate(() => navigator.userAgent)).toContain('Electron/')

    // The window paints wherever the run has put it: the overlay is drawn only in a page that does.
    const paint = await page.evaluate(() => new Promise<PaintState>((resolve) => {
      let frames = 0
      const count = () => { frames++; requestAnimationFrame(count) }
      requestAnimationFrame(count)
      setTimeout(() => resolve({ visibility: document.visibilityState, frames, screenX: window.screenX, screenY: window.screenY }), 500)
    }))
    console.log(`[window] ${JSON.stringify(paint)}`)
    expect(paint.visibility).toBe('visible')
    expect(paint.frames).toBeGreaterThan(5)

    // Every protocol message the frame posts to the app, with the origin it came from.
    await page.evaluate(() => {
      const seen: FrameMessage[] = []
      ;(window as unknown as { __frameMessages: FrameMessage[] }).__frameMessages = seen
      window.addEventListener('message', (event) => {
        const type = (event.data as { type?: unknown } | null)?.type
        if (typeof type === 'string' && type.startsWith('gamut:dashboard-')) seen.push({ type, origin: event.origin })
      })
    })
    const frameMessages = (type: string) => page.evaluate(
      (wanted) => (window as unknown as { __frameMessages: FrameMessage[] }).__frameMessages.filter((message) => message.type === wanted),
      type,
    )

    const apiUrl = await page.evaluate(() => window.electronAPI!.getApiUrl())
    const api = await playwright.request.newContext({ baseURL: apiUrl })
    const created = await api.post('/api/agents', { data: { name: `pointing-electron-${Date.now()}` } })
    expect(created.ok()).toBeTruthy()
    const { slug: agentSlug } = await created.json() as { slug: string }
    seedDashboard(agentSlug)
    await api.post(`/api/agents/${agentSlug}/start`)
    explain = async () => {
      await page.screenshot({ path: shot('electron-failure.png') })
      return {
        requests: await (await api.get(`/api/agents/${agentSlug}/dashboards/revenue/requests`)).json().catch(String),
        frameMessages: await page.evaluate(() => (window as unknown as { __frameMessages: FrameMessage[] }).__frameMessages),
        agentHidden: await page.evaluate(() => window.localStorage.getItem('gamut:dashboard-agent-hidden')),
      }
    }

    // The "show the agent" switch is kept per browser, and this window's storage outlives a run
    // (the user-data dir is not cleared): left on "hidden", nothing below would be drawn.
    await page.evaluate(() => window.localStorage.removeItem('gamut:dashboard-agent-hidden'))
    const dashboardUrl = new URL(page.url())
    dashboardUrl.hash = `/agents/${agentSlug}/dashboards/revenue`
    await page.goto(dashboardUrl.href)
    const frame = page.frameLocator('iframe')
    await expect(frame.getByTestId('emea-value')).toBeVisible({ timeout: 30_000 })

    // The point of this spec: the frame is another origin, and the app cannot read it.
    const appOrigin = new URL(page.url()).origin
    const frameUrl = page.frames().find((candidate) => candidate.url().includes('/artifacts/revenue'))?.url()
    if (!frameUrl) throw new Error('no dashboard frame')
    const frameOrigin = new URL(frameUrl).origin
    console.log(`[origins] app window: ${appOrigin} | dashboard frame: ${frameOrigin} | api: ${new URL(apiUrl).origin}`)
    expect(frameOrigin).not.toBe(appOrigin)
    expect(frameOrigin).toBe(new URL(apiUrl).origin)
    expect(await page.evaluate(() => document.querySelector('iframe')?.contentDocument ?? null)).toBeNull()

    // Nothing to show yet: no agent on the dashboard, and no switch for it.
    await expect(page.getByTestId('dashboard-show-menu')).toHaveCount(0)

    await frame.getByTestId('emea-value').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Comment here…' }).click()
    const composer = page.getByTestId('dashboard-comment-overlay')
    const sessionsPath = `/api/agents/${agentSlug}/sessions`
    const sessionCreated = page.waitForResponse((response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === sessionsPath)
    // The mock agent plans three tasks and holds the turn open.
    await composer.getByPlaceholder('What should change?').fill('plan the work to show this in euros')
    await page.keyboard.press('Enter')
    const sessionResponse = await sessionCreated
    const sent = (sessionResponse.request().postDataJSON() as { message: string }).message
    expect(sent).toContain('CSS selector `[data-testid="emea-value"]`')
    expect(sent).toContain('mark_dashboard_change')
    const { id: sessionId } = await sessionResponse.json() as { id: string }

    // The agent's avatar sits at the element, with what the session says it is doing.
    const agentAtWork = page.getByTestId('dashboard-point-agent')
    await expect(agentAtWork).toBeVisible({ timeout: 15_000 })
    await expect(agentAtWork).toHaveAttribute('data-session-id', sessionId)
    const status = page.getByTestId('dashboard-point-agent-status')
    await expect(status).toContainText('Agent')
    await expect(status).toContainText('Collecting last quarter\'s numbers', { timeout: 15_000 })
    const value = frame.getByTestId('emea-value')
    /** The avatar is on the element's box, wherever the page has put that now. */
    const expectAgentOnValue = () => expect.poll(async () => {
      const [target, avatar] = await Promise.all([value.boundingBox(), agentAtWork.boundingBox()])
      if (!target || !avatar) return 'no box'
      const on = avatar.x > target.x - 20 && avatar.x < target.x + target.width && avatar.y > target.y - 20 && avatar.y < target.y + target.height
      return on ? 'on the element' : `avatar ${JSON.stringify(avatar)} is off the element ${JSON.stringify(target)}`
    }, { timeout: 10_000 }).toBe('on the element')
    await expectAgentOnValue()
    // The position came across origins, in answer to the app's question.
    const locateResults = await frameMessages('gamut:dashboard-locate-result')
    expect(locateResults.length).toBeGreaterThan(0)
    expect(new Set(locateResults.map((message) => message.origin))).toEqual(new Set([frameOrigin]))
    await expect(page.getByTestId('dashboard-pointing-layer')).toHaveCSS('pointer-events', 'none')
    await page.screenshot({ path: shot('electron-agent-at-element.png') })

    // The status opens the session's own steps, with a link to the session.
    await status.click()
    const steps = page.getByTestId('dashboard-point-agent-steps')
    await expect(steps).toContainText('Collect last quarter\'s numbers')
    await expect(steps).toContainText('Send it for review')
    await expect(steps.getByTestId('dashboard-point-session-link')).toHaveAttribute('href', new RegExp(`/agents/${agentSlug}/sessions/${sessionId}$`))
    await page.screenshot({ path: shot('electron-agent-steps.png') })
    await status.click()
    await expect(steps).toHaveCount(0)

    // The agent marks what it changed: the element is outlined, with its one line on a click.
    const marked = await api.post(`/api/agent-bootstrap/${agentSlug}/events/dashboard-change-marked`, {
      headers: { Authorization: `Bearer ${agentToken(agentSlug)}` },
      data: { dashboardSlug: 'revenue', sessionId, selector: '#emea', note: 'EMEA is now shown in euros too.' },
    })
    expect(marked.status()).toBe(204)
    const outline = page.getByTestId('dashboard-point-changed')
    await expect(outline).toBeVisible({ timeout: 15_000 })
    const card = frame.locator('#emea')
    /** The outline is the card's box plus its 8px margin, wherever the page has put the card now. */
    const expectOutlineOnCard = () => expect.poll(async () => {
      const [target, outlined] = await Promise.all([card.boundingBox(), outline.boundingBox()])
      if (!target || !outlined) return 'no box'
      const on = Math.abs(outlined.x - (target.x - 8)) < 2 && Math.abs(outlined.y - (target.y - 8)) < 2
        && Math.abs(outlined.width - (target.width + 16)) < 2 && Math.abs(outlined.height - (target.height + 16)) < 2
      return on ? 'on the card' : `outline ${JSON.stringify(outlined)} is off the card ${JSON.stringify(target)}`
    }, { timeout: 10_000 }).toBe('on the card')
    await expectOutlineOnCard()
    await page.getByTestId('dashboard-point-changed-tag').click()
    await expect(page.getByTestId('dashboard-point-changed-card')).toContainText('EMEA is now shown in euros too.')
    await page.screenshot({ path: shot('electron-outline-and-note.png') })
    await page.getByTestId('dashboard-point-changed-tag').click()

    // The page scrolls: it says its layout moved, and the app asks again and follows.
    const scrollTo = (y: number) => frame.locator('body').evaluate((_body, top) => window.scrollTo(0, top), y)
    const before = { value: await value.boundingBox(), avatar: await agentAtWork.boundingBox(), moved: (await frameMessages('gamut:dashboard-layout-changed')).length }
    await scrollTo(60)
    await expect.poll(async () => (await value.boundingBox())?.y).toBeCloseTo(before.value!.y - 60, 0)
    await expect.poll(async () => (await agentAtWork.boundingBox())?.y, { timeout: 10_000 }).toBeCloseTo(before.avatar!.y - 60, 0)
    await expectAgentOnValue()
    await expectOutlineOnCard()
    const layoutChanges = await frameMessages('gamut:dashboard-layout-changed')
    expect(layoutChanges.length).toBeGreaterThan(before.moved)
    expect(new Set(layoutChanges.map((message) => message.origin))).toEqual(new Set([frameOrigin]))
    await page.screenshot({ path: shot('electron-after-scroll.png') })

    // Scrolled out of view, the agent is not drawn; back in view, it is.
    await scrollTo(1500)
    await expect(agentAtWork).toHaveCount(0, { timeout: 10_000 })
    await scrollTo(0)
    await expect(agentAtWork).toBeVisible({ timeout: 10_000 })
    await expectAgentOnValue()

    // The window narrows: the grid reflows, and the outline takes the card's new box.
    const wide = await card.boundingBox()
    await page.setViewportSize({ width: 1000, height: 800 })
    await expect.poll(async () => (await card.boundingBox())?.width).toBeLessThan(wide!.width - 20)
    await expectOutlineOnCard()
    await expectAgentOnValue()
    await page.screenshot({ path: shot('electron-after-resize.png') })
    await page.setViewportSize({ width: 1280, height: 800 })
    await expectOutlineOnCard()

    // The local switch hides the agent and its mark, for this window only.
    await page.getByTestId('dashboard-show-menu').click()
    await page.getByTestId('dashboard-show-agent-switch').click()
    await expect(agentAtWork).toHaveCount(0)
    await expect(outline).toHaveCount(0)
    await page.getByTestId('dashboard-show-agent-switch').click()
    await expect(agentAtWork).toBeVisible()
    await expect(outline).toBeVisible()
    await page.keyboard.press('Escape')

    // The turn ends with the change's card open: the agent leaves the element, and what it changed stays while it is read.
    await page.getByTestId('dashboard-point-changed-tag').click()
    await expect(page.getByTestId('dashboard-point-changed-card')).toBeVisible()
    expect((await api.post(`/api/agents/${agentSlug}/sessions/${sessionId}/interrupt`)).ok()).toBeTruthy()
    await expect(agentAtWork).toHaveCount(0, { timeout: 15_000 })
    await expect(outline).toBeVisible()
    // Still open: the turn ending does not take the card away from someone reading it.
    await expect(page.getByTestId('dashboard-point-changed-card')).toBeVisible()
    // Let go of it, and it leaves.
    await page.keyboard.press('Escape')
    // The pointer is still on its tag from the click, which also holds it: move away.
    await page.mouse.move(2, 2)
    await expect(outline).toHaveCount(0, { timeout: 20_000 })
    await api.dispose()
  } catch (error) {
    if (explain) console.log(`[failure] ${JSON.stringify(await explain().catch(String))}`)
    throw error
  } finally {
    await browser.close()
  }
})
