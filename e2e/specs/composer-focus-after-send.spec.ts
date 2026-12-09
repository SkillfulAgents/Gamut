import { test, expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test'
import { createAgent, createSession, gotoAgentSession, uniqueName, waitForSessionIdle } from '../helpers/agents'

async function openSession(page: Page, request: APIRequestContext, testInfo: TestInfo, name: string) {
  const agent = await createAgent(request, uniqueName(testInfo, name))
  const session = await createSession(request, agent, 'hello')
  await waitForSessionIdle(request, agent, session)
  await gotoAgentSession(page, agent, session)
  // Sends are held until released, so the disabled state during a send is observable on the fast mock.
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const holdSends = (fail = false) => page.route(`**/api/agents/${agent.slug}/sessions/${session.id}/messages`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    await held
    return fail ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }) : route.continue()
  })
  return { input: page.getByTestId('message-input'), holdSends, release }
}

// The composer refocuses one frame after a send ends, so a "focus stayed put" check waits that out first.
const afterRefocusFrame = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

// A follow-up send switches the editor off while it runs, which drops focus. The cursor comes back, so typing goes on.
for (const outcome of ['Enter', 'button', 'failed', 'narrow window'] as const) {
  test(`a follow-up send (${outcome}) leaves the cursor in the composer`, async ({ page, request }, testInfo) => {
    // A desktop window snapped to half a laptop screen is under the mobile width, and still has a keyboard.
    if (outcome === 'narrow window') await page.setViewportSize({ width: 720, height: 800 })
    const { input, holdSends, release } = await openSession(page, request, testInfo, 'Follow-up Send')
    await holdSends(outcome === 'failed')

    await input.click()
    await input.pressSequentially('first message')
    if (outcome === 'button') await page.getByTestId('send-button').click()
    else await input.press('Enter')
    await expect(input).toHaveAttribute('aria-disabled', 'true')
    release()

    await expect(input).toHaveAttribute('aria-disabled', 'false')
    await expect(input).toBeFocused()
    await page.keyboard.type(' next')
    await expect(input).toContainText('next')
  })
}

test('a control focused during a send keeps focus when the send ends', async ({ page, request }, testInfo) => {
  const { input, holdSends, release } = await openSession(page, request, testInfo, 'Send Focus Kept')
  await input.click()
  await input.pressSequentially('work slowly')
  await input.press('Enter')
  const stop = page.getByTestId('stop-button')
  await expect(stop).toBeVisible()

  await holdSends()
  await input.click()
  await input.pressSequentially('queued')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-disabled', 'true')
  await stop.focus()
  release()

  await expect(input).toHaveAttribute('aria-disabled', 'false')
  await afterRefocusFrame(page)
  await expect(stop).toBeFocused()
})

test('the cursor comes back after a send whose attachment upload fails again', async ({ page, request }, testInfo) => {
  const { input } = await openSession(page, request, testInfo, 'Upload Retry Send')
  // The first upload fails; the retry the send makes is held, then fails too.
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let uploads = 0
  await page.route('**/upload-file**', async (route) => {
    if (uploads++ > 0) await held
    await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' })
  })
  await page.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') })
  await expect(page.getByTestId('attachment-preview')).toHaveAttribute('data-attachment-status', 'error', { timeout: 15_000 })

  await input.click()
  await input.pressSequentially('with a file')
  // A selection in the composer's own text does not count as the person's elsewhere.
  await input.press('ControlOrMeta+a')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-disabled', 'true')
  release()
  await expect(input).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 })
  await expect(input).toBeFocused()
})

test('text selected on the page during a send stays selected when the send ends', async ({ page, request }, testInfo) => {
  const { input, holdSends, release } = await openSession(page, request, testInfo, 'Send Selection Kept')
  await holdSends()
  await input.click()
  await input.pressSequentially('first message')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-disabled', 'true')
  // Select the agent's reply, as someone copying it would, while the send runs.
  await page.getByTestId('message-assistant').first().evaluate((element) => window.getSelection()!.selectAllChildren(element))
  release()

  await expect(input).toHaveAttribute('aria-disabled', 'false')
  await afterRefocusFrame(page)
  await expect(input).not.toBeFocused()
  expect(await page.evaluate(() => window.getSelection()!.toString().length)).toBeGreaterThan(0)
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })

  test('a send does not pull focus back, so the on-screen keyboard stays down', async ({ page, request }, testInfo) => {
    const { input, holdSends, release } = await openSession(page, request, testInfo, 'Touch Send')
    expect(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches)).toBe(true)
    await holdSends()

    await input.click()
    await input.pressSequentially('first message')
    await page.getByTestId('send-button').click()
    await expect(input).toHaveAttribute('aria-disabled', 'true')
    release()

    await expect(input).toHaveAttribute('aria-disabled', 'false')
    await afterRefocusFrame(page)
    await expect(input).not.toBeFocused()
  })
})
