import { test, expect, type Page } from '@playwright/test'
import fs from 'fs'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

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
  </style>
</head>
<body>
  <h1>Q3 revenue by region</h1>
  <main class="grid">
    <div class="card" id="emea"><h2>EMEA</h2><span class="value" data-testid="emea-value">$1.2M</span></div>
    <div class="card" id="amer"><h2>Americas</h2><span class="value">$2.4M</span></div>
    <div class="card" id="apac"><h2>APAC</h2><span class="value">$0.9M</span></div>
  </main>
  <script>
    console.log('dashboard ready');
    console.error('Chart failed: series is undefined');
  </script>
</body>
</html>`

/** A dashboard the mock container reports as running and serves as-is. */
function seedDashboard(agentSlug: string) {
  const dataDir = process.env.SUPERAGENT_DATA_DIR
  if (!dataDir) throw new Error('SUPERAGENT_DATA_DIR is required for dashboard seeding')
  const dashboardDir = path.join(dataDir, 'agents', agentSlug, 'workspace', 'artifacts', 'revenue')
  fs.mkdirSync(dashboardDir, { recursive: true })
  fs.writeFileSync(path.join(dashboardDir, 'package.json'), JSON.stringify({ name: 'Q3 Revenue', version: '1.0.0' }))
  fs.writeFileSync(path.join(dashboardDir, 'index.html'), DASHBOARD_HTML)
}

async function openDashboard(page: Page, agentSlug: string) {
  await page.goto(`/agents/${agentSlug}/dashboards/revenue`)
  const frame = page.frameLocator('iframe')
  await expect(frame.getByTestId('emea-value')).toBeVisible({ timeout: 20_000 })
  // The inspector is injected ahead of the page's own scripts.
  await expect.poll(async () => page.frames().some((f) => f.url().includes('/artifacts/revenue'))).toBe(true)
  return frame
}

/**
 * The agent's own token for the host, as its container holds it: the mock
 * container runs no tools, so the test sends the event the mark tool would.
 */
function agentToken(agentSlug: string): string {
  const database = new DatabaseSync(path.join(process.env.SUPERAGENT_DATA_DIR!, 'superagent.db'), { readOnly: true })
  try {
    const row = database.prepare('select token from proxy_tokens where agent_slug = ?').get(agentSlug) as { token: string } | undefined
    if (!row) throw new Error(`no proxy token for ${agentSlug}`)
    return row.token
  } finally {
    database.close()
  }
}

/** The message the new session was created with. */
function nextSessionMessage(page: Page, agentSlug: string): Promise<string> {
  return page.waitForRequest((request) =>
    request.method() === 'POST' && new URL(request.url()).pathname === `/api/agents/${agentSlug}/sessions`,
  ).then((request) => (request.postDataJSON() as { message: string }).message)
}

test.describe('dashboard comments', () => {
  let agentSlug: string

  test.beforeEach(async ({ page }) => {
    const created = await page.request.post('/api/agents', { data: { name: `comments-e2e-${Date.now()}` } })
    agentSlug = (await created.json() as { slug: string }).slug
    seedDashboard(agentSlug)
    await page.request.post(`/api/agents/${agentSlug}/start`)
  })

  test('the toolbar comment lays the grid over the dashboard and starts a background session with the page context', async ({ page }) => {
    await openDashboard(page, agentSlug)

    await page.getByRole('button', { name: 'Add comment' }).click()
    const overlay = page.getByTestId('dashboard-comment-overlay')
    await expect(overlay).toBeVisible()
    await expect(overlay.getByText('Whole dashboard · click to pin a spot')).toBeVisible()

    const message = nextSessionMessage(page, agentSlug)
    await overlay.getByPlaceholder('What should change?').fill('Use our brand colours')
    await overlay.getByRole('button', { name: 'Send' }).click()

    const sent = await message
    expect(sent).toMatch(/^Use our brand colours\n\n\[Dashboard comment context:\]\n/)
    expect(sent).toContain('"Q3 Revenue" dashboard')
    expect(sent).toContain('files in /workspace/artifacts/revenue/')
    expect(sent).toContain('- Page: `/`')
    expect(sent).toContain('Not pinned to a spot')
    expect(sent).toContain('[log] dashboard ready')
    expect(sent).toContain('[error] Chart failed: series is undefined')

    await expect(page.getByText(/^Sent to /)).toBeVisible()
    await expect(overlay).toBeHidden()
    // The session runs in the background: the dashboard stays on screen.
    await expect(page).toHaveURL(new RegExp(`/agents/${agentSlug}/dashboards/revenue$`))
  })

  test('a right-click in the dashboard offers "Comment here", which pins the comment to what was under it', async ({ page }) => {
    const frame = await openDashboard(page, agentSlug)

    await frame.getByTestId('emea-value').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Comment here…' }).click()

    const overlay = page.getByTestId('dashboard-comment-overlay')
    await expect(overlay.getByText('Pinned to this spot · drag or click to move')).toBeVisible()

    const message = nextSessionMessage(page, agentSlug)
    await overlay.getByPlaceholder('What should change?').fill('Make this green')
    await page.keyboard.press('Enter')

    const sent = await message
    expect(sent).toMatch(/^Make this green\n/)
    expect(sent).toMatch(/- Pinned at \(\d+, \d+\) px in the viewport/)
    expect(sent).toContain('- Under the pin: <span.value>, reading "$1.2M", inside text "EMEA $1.2M"')
  })

  test('Escape leaves comment mode without sending anything', async ({ page }) => {
    await openDashboard(page, agentSlug)
    let created = false
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/agents/${agentSlug}/sessions`) created = true
    })

    await page.getByRole('button', { name: 'Add comment' }).click()
    const overlay = page.getByTestId('dashboard-comment-overlay')
    await expect(overlay).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(overlay).toBeHidden()
    await expect(page.getByRole('button', { name: 'Add comment' })).toHaveAttribute('aria-pressed', 'false')
    expect(created).toBe(false)
  })

  test('a pinned comment shows the agent at that element while it works, then its outline on what it changed', async ({ page }) => {
    const frame = await openDashboard(page, agentSlug)
    // Nothing to show yet: no agent on the dashboard, and no switch for it.
    await expect(page.getByTestId('dashboard-show-menu')).toHaveCount(0)

    await frame.getByTestId('emea-value').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Comment here…' }).click()
    const overlay = page.getByTestId('dashboard-comment-overlay')
    const message = nextSessionMessage(page, agentSlug)
    const created = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().endsWith(`/api/agents/${agentSlug}/sessions`))
    // The mock agent plans three tasks and holds the turn open.
    await overlay.getByPlaceholder('What should change?').fill('plan the work to show this in euros')
    await page.keyboard.press('Enter')

    // The agent is told how to find the element again, and how to say what it changed there.
    const sent = await message
    expect(sent).toContain('CSS selector `[data-testid="emea-value"]`')
    expect(sent).toContain('mark_dashboard_change')
    const { id: sessionId } = await (await created).json() as { id: string }

    // Its avatar sits at the element, marked as an agent, saying what the session says it is doing.
    const agentAtWork = page.getByTestId('dashboard-point-agent')
    await expect(agentAtWork).toBeVisible({ timeout: 15_000 })
    await expect(agentAtWork).toHaveAttribute('data-session-id', sessionId)
    const status = page.getByTestId('dashboard-point-agent-status')
    await expect(status).toContainText('Agent')
    await expect(status).toContainText('Collecting last quarter\'s numbers', { timeout: 15_000 })
    const value = await frame.getByTestId('emea-value').boundingBox()
    const avatar = await agentAtWork.boundingBox()
    if (!value || !avatar) throw new Error('the value or the agent has no box')
    // On the element, not somewhere near the top of the frame.
    expect(avatar.x).toBeGreaterThan(value.x - 20)
    expect(avatar.x).toBeLessThan(value.x + value.width)
    expect(avatar.y).toBeGreaterThan(value.y - 20)
    expect(avatar.y).toBeLessThan(value.y + value.height)

    // The overlay takes no click from the dashboard: the element under the status still gets right-clicks elsewhere on it.
    await expect(page.getByTestId('dashboard-pointing-layer')).toHaveCSS('pointer-events', 'none')

    // The status opens the session's own steps, with a link to the session.
    await status.click()
    const steps = page.getByTestId('dashboard-point-agent-steps')
    await expect(steps).toContainText('Collect last quarter\'s numbers')
    await expect(steps).toContainText('Send it for review')
    await expect(steps.getByTestId('dashboard-point-session-link')).toHaveAttribute('href', new RegExp(`/agents/${agentSlug}/sessions/${sessionId}$`))

    // The agent marks what it changed: the element is outlined, with its one line on a click.
    const marked = await page.request.post(`/api/agent-bootstrap/${agentSlug}/events/dashboard-change-marked`, {
      headers: { Authorization: `Bearer ${agentToken(agentSlug)}` },
      data: { dashboardSlug: 'revenue', sessionId, selector: '#emea', note: 'EMEA is now shown in euros too.' },
    })
    expect(marked.status()).toBe(204)
    const outline = page.getByTestId('dashboard-point-changed')
    await expect(outline).toBeVisible({ timeout: 15_000 })
    const card = await frame.locator('#emea').boundingBox()
    const outlined = await outline.boundingBox()
    if (!card || !outlined) throw new Error('the card or its outline has no box')
    expect(Math.abs(outlined.x - (card.x - 8))).toBeLessThan(2)
    expect(Math.abs(outlined.width - (card.width + 16))).toBeLessThan(2)
    await page.getByTestId('dashboard-point-changed-tag').click()
    await expect(page.getByTestId('dashboard-point-changed-card')).toContainText('EMEA is now shown in euros too.')
    // A press inside the dashboard is a press elsewhere: the page tells the app, and the card closes.
    await frame.locator('h1').click()
    await expect(page.getByTestId('dashboard-point-changed-card')).toHaveCount(0)

    // The local switch hides the agent, and only for this browser.
    await page.getByTestId('dashboard-show-menu').click()
    await page.getByTestId('dashboard-show-agent-switch').click()
    await expect(agentAtWork).toHaveCount(0)
    await expect(outline).toHaveCount(0)
    await page.getByTestId('dashboard-show-agent-switch').click()
    await expect(agentAtWork).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('dashboard-show-menu-content')).toHaveCount(0)

    // A narrow window keeps the header's room for the page's name: the eye and the other buttons move
    // into one menu, and the switch works from there, so what was hidden can always be shown again.
    const wide = page.viewportSize()
    if (!wide) throw new Error('the page has no viewport')
    await page.setViewportSize({ width: 820, height: wide.height })
    await expect(page.getByTestId('dashboard-show-menu')).toBeHidden()
    await page.getByTestId('dashboard-more-menu').click()
    const inMenu = page.getByTestId('dashboard-more-menu-content').getByTestId('dashboard-show-agent-switch')
    await inMenu.click()
    await expect(agentAtWork).toHaveCount(0)
    await inMenu.click()
    await expect(agentAtWork).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('dashboard-more-menu-content')).toHaveCount(0)
    await page.setViewportSize(wide)
    await expect(page.getByTestId('dashboard-more-menu')).toBeHidden()
    await expect(page.getByTestId('dashboard-show-menu')).toBeVisible()

    // The turn ends with the change's card open: the agent leaves the element, and what it changed stays while it is read.
    await page.getByTestId('dashboard-point-changed-tag').click()
    await expect(page.getByTestId('dashboard-point-changed-card')).toBeVisible()
    expect((await page.request.post(`/api/agents/${agentSlug}/sessions/${sessionId}/interrupt`)).ok()).toBeTruthy()
    await expect(agentAtWork).toHaveCount(0, { timeout: 15_000 })
    await expect(outline).toBeVisible()
    // Still open: the turn ending does not take the card away from someone reading it.
    await expect(page.getByTestId('dashboard-point-changed-card')).toBeVisible()
    // Let go of it: it is a notice, not a part of the dashboard. A few seconds, then gone.
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('dashboard-point-changed-card')).toHaveCount(0)
    // The pointer is still on its tag from the click, which also holds it: move away.
    await page.mouse.move(2, 2)
    await expect(outline).toHaveCount(0, { timeout: 20_000 })
    // The account remembers, so it is not shown again: not after a reload, nor on another device.
    const workUrl = `/api/agents/${agentSlug}/dashboards/revenue/work`
    await expect.poll(async () => (await (await page.request.get(workUrl)).json() as { seenThrough: number }).seenThrough).toBeGreaterThan(0)
    const listed = page.waitForResponse((response) => response.url().endsWith(workUrl) && response.request().method() === 'GET')
    await page.reload()
    await listed
    await expect(page.frameLocator('iframe').getByTestId('emea-value')).toBeVisible({ timeout: 30_000 })
    // Long enough for the page to have been asked where the element is, had it been listed as unseen.
    await page.waitForFunction(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
    await expect(outline).toHaveCount(0)
  })
})
