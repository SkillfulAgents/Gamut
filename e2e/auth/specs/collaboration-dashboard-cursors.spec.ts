import { test, expect, type BrowserContext, type Locator, type Page, type WebSocket } from '@playwright/test'
import fs from 'fs'
import path from 'path'
import { AppPage } from '../../pages/app.page'

/**
 * Teammates' cursors on a shared dashboard, across three signed-in browsers of
 * different sizes: an arrow lands on the same element in each window, a Viewer
 * takes part, a cursor out of view is a chip that scrolls there, a held press
 * is a "look here", and a cursor goes when its owner's
 * pointer leaves, their page reloads or their tab closes.
 *
 * Here the app and the dashboard share an origin. The desktop app, where they
 * do not, is `e2e/electron/dashboard-cursors.spec.ts`.
 */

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
    #notes { padding: 24px; background: white; border: 1px solid #e2e8f0; border-radius: 12px; }
  </style>
</head>
<body>
  <h1>Q3 revenue by region</h1>
  <main class="grid">
    <div class="card" id="emea"><h2>EMEA</h2><span class="value" data-testid="emea-value">$1.2M</span></div>
    <div class="card" id="amer"><h2>Americas</h2><span class="value">$2.4M</span></div>
    <div class="card" id="apac"><h2>APAC</h2><button id="recount" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Recount</button></div>
  </main>
  <div class="tall"></div>
  <div id="notes">Notes at the bottom of the page</div>
</body>
</html>`

interface Person { id: string; name: string; context: BrowserContext }

const DATA_DIR = path.join(path.resolve(process.env.SUPERAGENT_DATA_DIR ?? '.e2e-data-auth'), 'collaboration')

/** A dashboard the mock container reports as running and serves as-is. The auth suite's server keeps its data under `collaboration/`. */
function seedDashboard(agentSlug: string) {
  const dashboardDir = path.join(DATA_DIR, 'agents', agentSlug, 'workspace', 'artifacts', 'revenue')
  fs.mkdirSync(dashboardDir, { recursive: true })
  fs.writeFileSync(path.join(dashboardDir, 'package.json'), JSON.stringify({ name: 'Q3 Revenue', version: '1.0.0' }))
  fs.writeFileSync(path.join(dashboardDir, 'index.html'), DASHBOARD_HTML)
}

async function openDashboard(page: Page, agentSlug: string) {
  // A cold dev server compiles the app on the first load.
  const app = new AppPage(page)
  await app.goto()
  await app.waitForAppLoaded(60_000)
  await page.goto(`/agents/${agentSlug}/dashboards/revenue`)
  await expect(page.frameLocator('iframe').getByTestId('emea-value')).toBeVisible({ timeout: 30_000 })
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('the element has no box')
  return box
}

/**
 * Puts this person's pointer on a point inside an element of their dashboard, as fractions of its box.
 * Name an element with no element inside it: a position is anchored to the innermost element under the
 * pointer, which is what keeps it on the same content in a window where the page is laid out differently.
 */
async function pointAt(page: Page, selector: string, fx: number, fy: number) {
  const box = await boxOf(page.frameLocator('iframe').locator(selector))
  // Two moves: the first enters the frame, so the second is a move inside it wherever the pointer was.
  await page.mouse.move(box.x + box.width * fx - 3, box.y + box.height * fy - 3)
  await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy)
}

/** A teammate's arrow, by the first name on it. */
function cursorOf(page: Page, firstName: string): Locator {
  return page.getByTestId('dashboard-cursor').filter({ has: page.getByTestId('dashboard-cursor-name').getByText(firstName, { exact: true }) })
}

/** The chip that stands for a teammate pointing outside this window's view. */
function chipOf(page: Page, firstName: string): Locator {
  return page.getByTestId('dashboard-cursor-edge-chip').filter({ hasText: firstName })
}

/** The arrow's tip is at the same point of the same element in this window, whatever its size. */
async function expectCursorAt(page: Page, firstName: string, selector: string, fx: number, fy: number) {
  await expect(async () => {
    const element = await boxOf(page.frameLocator('iframe').locator(selector))
    const arrow = await boxOf(cursorOf(page, firstName))
    expect(Math.abs(arrow.x - (element.x + element.width * fx))).toBeLessThan(2)
    expect(Math.abs(arrow.y - (element.y + element.height * fy))).toBeLessThan(2)
  }).toPass({ timeout: 15_000 })
}

test('teammates see each other’s cursors on a shared dashboard, at the same element in windows of different sizes', async ({ browser, page, baseURL }) => {
  test.setTimeout(240_000)
  const stamp = Date.now()
  const contexts: BrowserContext[] = []
  const people: Person[] = []
  const refused: string[] = []
  try {
    const sizes = [{ width: 1280, height: 800 }, { width: 1000, height: 680 }, { width: 1500, height: 900 }]
    await page.setViewportSize(sizes[0])
    for (const [index, name] of [`Maya M${stamp}`, `Sam S${stamp}`, `Nora N${stamp}`].entries()) {
      const context = index === 0 ? page.context() : await browser.newContext({ baseURL, viewport: sizes[index] })
      if (index > 0) contexts.push(context)
      const response = await context.request.post('/api/auth/sign-up/email', { data: { name, email: `dash-cursors-${stamp}-${index}@example.test`, password: 'CollaborationTesting123!' } })
      expect(response.ok()).toBeTruthy()
      const { user } = await response.json()
      people.push({ id: user.id, name, context })
      expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
    }
    const [, sam, nora] = people

    const created = await page.request.post('/api/agents', { data: { name: `Revenue Analyst ${stamp}` } })
    expect(created.ok()).toBeTruthy()
    const agent = await created.json() as { slug: string }
    const endpoint = `/api/agents/${agent.slug}`
    seedDashboard(agent.slug)
    expect((await page.request.post(`${endpoint}/start`)).ok()).toBeTruthy()
    for (const [person, role] of [[sam, 'user'], [nora, 'viewer']] as const) {
      expect((await page.request.post(`${endpoint}/access`, { data: { userId: person.id, role } })).status()).toBe(201)
    }

    const samPage = await sam.context.newPage()
    const noraPage = await nora.context.newPage()
    const traffic: string[] = []
    const soloRoster = page.waitForResponse(response => response.url().endsWith('/agents/presence/batch') && response.ok(), { timeout: 60_000 })
    page.context().on('request', request => {
      if (/\/dashboards\/revenue\/(live|pointer)$/.test(request.url())) traffic.push(request.url())
    })
    const connected = new Map<Page, Set<WebSocket>>()
    const observeCursors = (tab: Page) => {
      const open = new Set<WebSocket>()
      connected.set(tab, open)
      tab.on('websocket', socket => {
        if (!socket.url().endsWith('/dashboards/revenue/cursors')) return
        traffic.push(socket.url())
        socket.on('close', () => { open.delete(socket) })
        socket.on('socketerror', error => refused.push(error))
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload === 'string' && payload.includes('"ready"')) open.add(socket)
        })
      })
    }
    for (const opened of [page, samPage, noraPage]) {
      observeCursors(opened)
      await openDashboard(opened, agent.slug)
      if (opened === page) {
        await soloRoster
        await expect(page.getByTestId('presence-row-dashboard')).toHaveCount(0)
        await pointAt(page, '#amer h2', 0.1, 0.5)
        await page.mouse.move(5, 5)
        await expect(page.getByTestId('dashboard-show-menu')).toHaveCount(0)
        expect(traffic).toEqual([])

        // A second visible tab belonging to Maya is still one person.
        const duplicate = await page.context().newPage()
        observeCursors(duplicate)
        await Promise.all([
          duplicate.waitForResponse(response => response.url().endsWith('/agents/presence/batch') && response.ok()),
          openDashboard(duplicate, agent.slug),
        ])
        await pointAt(duplicate, '#amer h2', 0.2, 0.5)
        await expect(duplicate.getByTestId('dashboard-show-menu')).toHaveCount(0)
        await duplicate.close()
        expect(traffic).toEqual([])
      }
    }
    for (const opened of [page, samPage, noraPage]) {
      await expect(opened.getByTestId('presence-row-dashboard')).toBeVisible({ timeout: 15_000 })
      // In Sam's window, narrower than 1024 px, the eye is in the header's menu with the other buttons.
      await expect(opened.getByTestId(opened === samPage ? 'dashboard-more-menu' : 'dashboard-show-menu')).toBeVisible({ timeout: 15_000 })
      await expect(opened.getByTestId('dashboard-show-menu')).toHaveCount(1, { timeout: 15_000 })
    }
    await expect.poll(() => [page, samPage, noraPage].map(tab => connected.get(tab)?.size)).toEqual([1, 1, 1])
    // In a narrow window the header's buttons are in one menu. The cursors switch is there, and it works.
    await noraPage.setViewportSize({ width: 820, height: 680 })
    await noraPage.getByTestId('dashboard-request-button').click({ trial: true })
    await noraPage.getByTestId('presence-row-dashboard').click({ trial: true })
    await noraPage.getByTestId('dashboard-more-menu').click()
    const narrowSwitch = noraPage.getByTestId('dashboard-more-menu-content').getByTestId('dashboard-show-cursors-switch')
    await expect(narrowSwitch).toHaveAttribute('aria-checked', 'true')
    await narrowSwitch.click()
    await expect(narrowSwitch).toHaveAttribute('aria-checked', 'false')
    await narrowSwitch.click()
    await expect(narrowSwitch).toHaveAttribute('aria-checked', 'true')
    await noraPage.keyboard.press('Escape')
    await expect(noraPage.getByTestId('dashboard-more-menu-content')).toHaveCount(0)
    await noraPage.setViewportSize(sizes[2])
    await expect(page.getByRole('button', { name: 'Add comment' })).toBeVisible()

    // Sam points at the EMEA figure: Maya and Nora see his arrow at that point of the figure, with his name.
    await pointAt(samPage, '[data-testid="emea-value"]', 0.25, 0.75)
    await expectCursorAt(page, 'Sam', '[data-testid="emea-value"]', 0.25, 0.75)
    await expectCursorAt(noraPage, 'Sam', '[data-testid="emea-value"]', 0.25, 0.75)
    // His own cursor is never drawn back to him.
    await expect(samPage.getByTestId('dashboard-cursor')).toHaveCount(0)

    // Nora is a Viewer: she cannot instruct the agent, and still takes part.
    await pointAt(noraPage, '#amer h2', 0.1, 0.5)
    await expectCursorAt(page, 'Nora', '#amer h2', 0.1, 0.5)
    await expectCursorAt(samPage, 'Nora', '#amer h2', 0.1, 0.5)
    await expect(page.getByTestId('dashboard-cursor')).toHaveCount(2)

    // The name is up for a few seconds after an arrow arrives, then gone; resting your own pointer on the arrow brings it back.
    const samsName = cursorOf(page, 'Sam').getByTestId('dashboard-cursor-name')
    await expect(samsName).toHaveCSS('opacity', '0', { timeout: 15_000 })
    const samsArrow = await boxOf(cursorOf(page, 'Sam'))
    await page.mouse.move(samsArrow.x + 5, samsArrow.y + 5)
    await page.mouse.move(samsArrow.x + 8, samsArrow.y + 9)
    await expect(samsName).toHaveCSS('opacity', '1', { timeout: 15_000 })
    await page.mouse.move(5, 5)
    await expect(samsName).toHaveCSS('opacity', '0', { timeout: 15_000 })

    // A held press is a "look here": a ring on the others' dashboards. The page is left as it was, so the
    // press is still a click when it ends. The ring lasts about a second, so its arrival is recorded, not caught.
    await page.evaluate(() => {
      const seen = window as unknown as { __lookSeen?: boolean }
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="dashboard-cursor-look"]')) seen.__lookSeen = true
      }).observe(document.body, { childList: true, subtree: true })
    })
    const recount = samPage.frameLocator('iframe').locator('#recount')
    await pointAt(samPage, '#recount', 0.5, 0.5)
    await samPage.mouse.down()
    await expect.poll(() => page.evaluate(() => (window as unknown as { __lookSeen?: boolean }).__lookSeen === true), { timeout: 15_000 }).toBe(true)
    await samPage.mouse.up()
    await expect(recount).toHaveAttribute('data-clicks', '1')

    // Sam and Nora call for a look at the same time, at different things: Maya gets both rings at once, and each
    // of them gets the other's. The most rings on screen together is recorded, since a ring lasts about a second.
    const watchRings = (watched: Page) => watched.evaluate(() => {
      const seen = window as unknown as { __mostRings?: number }
      seen.__mostRings = 0
      new MutationObserver(() => {
        seen.__mostRings = Math.max(seen.__mostRings ?? 0, document.querySelectorAll('[data-testid="dashboard-cursor-look"]').length)
      }).observe(document.body, { childList: true, subtree: true })
    })
    const mostRings = (watched: Page) => watched.evaluate(() => (window as unknown as { __mostRings?: number }).__mostRings ?? 0)
    // Sam's ring from before has played out: it would be counted, and a person's looks are sent at most once a second.
    await expect(page.getByTestId('dashboard-cursor-look')).toHaveCount(0, { timeout: 15_000 })
    for (const watched of [page, samPage, noraPage]) await watchRings(watched)
    await pointAt(samPage, '[data-testid="emea-value"]', 0.5, 0.5)
    await pointAt(noraPage, '#amer h2', 0.1, 0.5)
    await Promise.all([samPage.mouse.down(), noraPage.mouse.down()])
    await expect.poll(() => mostRings(page), { timeout: 15_000 }).toBe(2)
    await expect.poll(() => mostRings(samPage), { timeout: 15_000 }).toBe(1)
    await expect.poll(() => mostRings(noraPage), { timeout: 15_000 }).toBe(1)
    await Promise.all([samPage.mouse.up(), noraPage.mouse.up()])
    // Both arrows are where each of them looked.
    await expectCursorAt(page, 'Sam', '[data-testid="emea-value"]', 0.5, 0.5)
    await expectCursorAt(page, 'Nora', '#amer h2', 0.1, 0.5)

    // Sam scrolls to the bottom and points there: for Maya, who has not scrolled, he is a chip at the edge.
    await samPage.frameLocator('iframe').locator('#notes').scrollIntoViewIfNeeded()
    await pointAt(samPage, '#notes', 0.5, 0.5)
    const chip = chipOf(page, 'Sam')
    await expect(chip).toBeVisible({ timeout: 15_000 })
    await expect(cursorOf(page, 'Sam')).toHaveCount(0)
    // The chip takes her there, and the arrow is on the notes. Nora, still at the top, is now the one out of view.
    await chip.click()
    await expect(page.frameLocator('iframe').locator('#notes')).toBeInViewport({ timeout: 15_000 })
    await expectCursorAt(page, 'Sam', '#notes', 0.5, 0.5)
    await expect(chip).toHaveCount(0)
    await expect(chipOf(page, 'Nora')).toBeVisible()

    // Maya hides teammates' cursors: nothing is drawn for her, and hers is still shown to the others.
    await page.getByTestId('dashboard-show-menu').click()
    await page.getByTestId('dashboard-show-cursors-switch').click()
    await expect(page.getByTestId('dashboard-cursors')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await pointAt(page, '#notes', 0.1, 0.5)
    await expectCursorAt(samPage, 'Maya', '#notes', 0.1, 0.5)
    await page.getByTestId('dashboard-show-menu').click()
    await page.getByTestId('dashboard-show-cursors-switch').click()
    await page.keyboard.press('Escape')
    await expectCursorAt(page, 'Sam', '#notes', 0.5, 0.5)

    // Maya refreshes the dashboard: the page her pointer was on is gone, so her cursor is, until she moves again.
    // Sam's is drawn again on her new page, where the notes are now below her view.
    await pointAt(page, '#notes', 0.1, 0.5)
    await expectCursorAt(samPage, 'Maya', '#notes', 0.1, 0.5)
    await page.getByRole('button', { name: 'Refresh dashboard' }).click()
    await expect(cursorOf(samPage, 'Maya')).toHaveCount(0, { timeout: 15_000 })
    await expect(chipOf(page, 'Sam')).toBeVisible({ timeout: 30_000 })
    await expectCursorAt(page, 'Nora', '#amer h2', 0.1, 0.5)
    await pointAt(page, '#apac h2', 0.1, 0.5)
    await samPage.frameLocator('iframe').locator('#emea').scrollIntoViewIfNeeded()
    await expectCursorAt(samPage, 'Maya', '#apac h2', 0.1, 0.5)

    // A pointer that leaves the dashboard for the app around it takes its arrow away.
    await expect(cursorOf(page, 'Nora')).toHaveCount(1)
    await noraPage.mouse.move(5, 5)
    await expect(cursorOf(page, 'Nora')).toHaveCount(0, { timeout: 15_000 })

    // So does closing the tab.
    await samPage.close()
    await expect(page.getByTestId('dashboard-cursor-edge-chip')).toHaveCount(0, { timeout: 15_000 })
    await expect(page.getByTestId('dashboard-cursor')).toHaveCount(0)

    // With the last teammate gone, cursor capture stops but solo comments still work.
    await noraPage.goto('/')
    await expect(page.getByTestId('dashboard-show-menu')).toHaveCount(0, { timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Add comment' })).toBeVisible()
    expect(refused).toEqual([])
  } finally {
    for (const context of contexts) await context.close()
  }
})
