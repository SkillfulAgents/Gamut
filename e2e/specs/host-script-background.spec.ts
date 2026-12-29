import { test, expect, type Page } from '@playwright/test'
import { AppPage } from '../pages/app.page'
import { AgentPage } from '../pages/agent.page'
import { SessionPage } from '../pages/session.page'

/**
 * A host script that goes on in the background: the agent's turn ends, the
 * session waits on the script, and the user sees it running and can stop it.
 * The mock's "run long script seconds=<n>" asks for a script that prints a
 * line a second. The script really runs, under zsh, so on macOS only.
 */
test.describe('Host script in the background', () => {
  test.skip(process.platform !== 'darwin', 'host scripts run on the machine itself, and need macOS here')

  let agentPage: AgentPage
  let sessionPage: SessionPage

  const row = (page: Page) => page.getByTestId('wait-activity-row')
  const notice = (page: Page) => page.getByTestId('script-finished-notice')

  test.beforeEach(async ({ page }, testInfo) => {
    const appPage = new AppPage(page)
    agentPage = new AgentPage(page)
    sessionPage = new SessionPage(page)
    await appPage.goto()
    await appPage.waitForAgentsLoaded()
    await agentPage.createAgent(`Host Script Agent ${testInfo.workerIndex}-${Date.now()}`)
  })

  async function startScript(page: Page, seconds: number) {
    await sessionPage.sendMessage(`run long script seconds=${seconds}`)
    await sessionPage.waitForScriptRunRequest()
    await sessionPage.approveScriptRun()
    await expect(row(page)).toBeVisible({ timeout: 10000 })
  }

  test('shows the script running once the agent stopped, and resumes the agent when it ends', async ({ page }) => {
    await startScript(page, 7)
    await expect(sessionPage.getAssistantMessages().filter({ hasText: 'Thank you for providing' })).toBeVisible()
    await expect(page.getByTestId('activity-indicator-header')).toContainText('Waiting for a script on your machine')
    await expect(row(page)).toContainText('Script on your machine a read-only scan of disk usage on this Mac')
    await expect(page.getByTestId('stop-task-button')).toBeVisible()

    // The session is idle: nothing keeps the agent awake, and the user can go on talking to it.
    await agentPage.waitForStatus('idle', 15000)
    await sessionPage.waitForInputEnabled(5000)

    // It survives a reload: the wait is the server's.
    await page.reload()
    await expect(row(page)).toBeVisible({ timeout: 10000 })

    await expect(notice(page)).toContainText('a read-only scan of disk usage on this Mac finished', { timeout: 15000 })
    await expect(row(page)).toHaveCount(0)
    // The notice started a turn, which the agent answered.
    await expect(sessionPage.getAssistantMessages()).toHaveCount(2, { timeout: 10000 })
  })

  test('stops it from its row, without waking the agent', async ({ page }) => {
    await startScript(page, 60)
    await page.getByTestId('stop-task-button').click()
    await expect(row(page)).toHaveCount(0, { timeout: 10000 })
    await expect(notice(page)).toContainText('was stopped', { timeout: 10000 })
    await agentPage.waitForStatus('idle', 15000)
    await expect(sessionPage.getAssistantMessages()).toHaveCount(1)
  })

  test('opens it in the drawer, with its script and then its output', async ({ page }) => {
    await startScript(page, 5)
    await page.getByTestId('wait-activity-open').click()
    const detail = page.getByTestId('background-task-detail')
    await expect(detail.getByTestId('background-task-status')).toHaveText('Running')
    await expect(detail).toContainText('while [ $i -lt 5 ]')
    await expect(detail.getByTestId('background-task-status')).toHaveText('Done', { timeout: 15000 })
    await expect(detail.getByTestId('background-task-output')).toContainText('all folders sized')
    await expect(detail.getByTestId('background-task-stop')).toHaveCount(0)
  })

  test('Stop asks before ending it, and says that it ends', async ({ page }) => {
    await startScript(page, 60)
    await expect(sessionPage.getStopButton()).toHaveAttribute('aria-label', 'Stop background processes', { timeout: 10000 })
    await sessionPage.getStopButton().click()
    const dialog = page.getByTestId('stop-session-dialog')
    await expect(dialog).toContainText('Stopping ends it now.')
    await expect(page.getByTestId('stop-session-dialog-tasks')).toContainText('a read-only scan of disk usage on this Mac')
    await page.getByTestId('stop-session-everything').click()
    await expect(row(page)).toHaveCount(0, { timeout: 10000 })
    await expect(sessionPage.getActivityIndicator()).not.toBeVisible({ timeout: 10000 })
  })
})
