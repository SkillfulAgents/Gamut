import { test, expect } from '@playwright/test'
import { AppPage } from '../pages/app.page'
import { AgentPage } from '../pages/agent.page'
import { SessionPage } from '../pages/session.page'

test.describe('Resource Usage', () => {
  test('the composer ring opens the Resources tab with each session, the browser and the rest', async ({ page }, testInfo) => {
    const appPage = new AppPage(page)
    const agentPage = new AgentPage(page)
    const sessionPage = new SessionPage(page)
    await appPage.goto()
    await appPage.waitForAgentsLoaded()
    await agentPage.createAgent(`Resources Agent ${testInfo.workerIndex}-${Date.now()}`)

    await sessionPage.sendMessage('hello')
    await sessionPage.waitForResponse()

    // The mock container reports 256 MB of 2 GB in use: 96 MB for each session it holds, 32 MB for the browser.
    const hint = page.getByTestId('resource-usage-hint')
    await expect(hint).toBeVisible({ timeout: 20000 })
    await expect(hint).toHaveAttribute('aria-label', 'Open Resource Usage, 13% of memory used')
    await hint.click()

    const tray = page.getByTestId('resources-tray')
    await expect(tray.getByTestId('resources-percent')).toHaveText('13% used')
    await expect(tray.getByText('256 MB / 2.0 GB')).toBeVisible()
    const rows = tray.getByTestId('resource-row')
    await expect(rows.first()).toContainText('96 MB')
    await expect(rows.filter({ hasText: 'Browser' })).toContainText('32 MB')
    await expect(rows.last()).toContainText('Other')
  })
})
