/**
 * An agent's html preview with a form gets the app's Send to agent and Add to reply buttons. The
 * 'html preview form' mock scenario renders a lead-triage form whose page also keeps posting
 * values on its own, which must never reach the chat.
 */
import { test, expect } from '@playwright/test'
import { AppPage } from '../pages/app.page'
import { SessionPage } from '../pages/session.page'
import { createAgent, createSession, openAgentSession, waitForSessionIdle } from '../helpers/agents'

test('an html form reaches the agent as the person\'s message only from the app\'s Send button', async ({ page, request }, testInfo) => {
  const agent = await createAgent(request, `Form Agent ${testInfo.workerIndex}-${Date.now()}`)
  const session = await createSession(request, agent, `setup form ${testInfo.workerIndex}`)
  await waitForSessionIdle(request, agent, session)
  const appPage = new AppPage(page)
  const sessionPage = new SessionPage(page)
  await appPage.goto()
  await appPage.waitForAgentsLoaded()
  await openAgentSession(page, agent, session)
  await sessionPage.waitForInputEnabled(15000)

  await sessionPage.sendMessage('html preview form')
  await sessionPage.waitForInputEnabled(20000)
  const preview = page.frameLocator('iframe[title="HTML preview"]').last()
  await preview.locator('input[value="Acme"]').check()
  await preview.locator('input[value="Initech"]').check()
  await preview.locator('select[name="owner"]').selectOption('Mike')

  // A required field left blank: the browser flags it and nothing is sent.
  await page.getByRole('button', { name: 'Send to agent' }).click()
  await expect(page.getByText('From preview: Lead triage')).toHaveCount(0)
  await preview.locator('input[name="reason"]').fill('Fit our ICP')
  await page.getByRole('button', { name: 'Send to agent' }).click()
  await expect(page.getByText('From preview: Lead triage')).toBeVisible()
  await expect(page.getByText('keep: Acme, Initech')).toBeVisible()
  await expect(page.getByText('reason: Fit our ICP')).toBeVisible()
  await expect(page.getByText(/^preview:/)).toHaveCount(0)
  await expect(page.getByText('UNASKED')).toHaveCount(0)
})
