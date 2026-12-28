import { test, expect, type Page } from '@playwright/test'
import { createAgent, createSession, gotoAgentSession } from '../helpers/agents'
import { SessionPage } from '../pages/session.page'
import { mockRecorder } from '../helpers/mock-recorder'

async function openConversation(page: Page, name: string) {
  const agent = await createAgent(page.request, name)
  const conversation = await createSession(page.request, agent, 'Suggest a pilot rollout plan')
  await gotoAgentSession(page, agent, conversation)
  const session = new SessionPage(page)
  await session.waitForResponse(15000)
  await session.waitForInputEnabled()
  return { session, input: page.getByTestId('message-input') }
}

test('adjacent quotes fit the normal text line and leave the caret beside the last chip', async ({ page }) => {
  test.setTimeout(60000)
  const { input } = await openConversation(page, 'Quote spacing ' + Date.now())
  const source = page.locator('[data-quote-source] p').first()
  for (const short of [true, false]) {
    await source.click()
    await source.evaluate((el, short) => {
      const text = el.firstChild!
      window.getSelection()!.setBaseAndExtent(text, 0, text, short ? 4 : text.textContent!.length)
    }, short)
    await expect(page.getByRole('button', { name: 'Quote Enter' })).toBeVisible()
    await page.keyboard.press('Enter')
  }
  await page.keyboard.type('next')
  await expect(input.locator('[data-citation]')).toHaveCount(2)
  const spacing = await input.evaluate(el => {
    const line = el.querySelector('p')!
    const [first, second] = Array.from(el.querySelectorAll('[data-citation]'), chip => chip.getBoundingClientRect())
    const typed = document.createRange()
    typed.selectNodeContents(window.getSelection()!.focusNode!)
    return {
      height: line.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(line).lineHeight),
      between: second.left - first.right,
      after: typed.getBoundingClientRect().left - second.right,
    }
  })
  expect(spacing.height).toBeCloseTo(spacing.lineHeight, 1)
  expect(spacing.between).toBeGreaterThanOrEqual(0)
  expect(spacing.between).toBeLessThanOrEqual(6)
  expect(spacing.after).toBeGreaterThanOrEqual(0)
  expect(spacing.after).toBeLessThanOrEqual(4)
})

test('holding the Enter that quotes inserts one quote and does not send it', async ({ page }) => {
  test.setTimeout(60000)
  const { input } = await openConversation(page, 'Quote held Enter ' + Date.now())
  const sent = page.getByTestId('message-user')
  const before = await sent.count()
  await page.locator('[data-quote-source] p').first().selectText()
  await expect(page.getByRole('button', { name: 'Quote Enter' })).toBeVisible()
  await page.keyboard.down('Enter')
  await expect(input.locator('[data-citation]')).toHaveCount(1)
  // Both downs are repeats, even after another key has come and gone.
  await page.keyboard.down('Enter')
  await page.keyboard.press('Shift')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(input.locator('[data-citation]')).toHaveCount(1)
  await expect(sent).toHaveCount(before)
  // A press of its own still sends.
  await page.keyboard.press('Enter')
  await expect(sent).toHaveCount(before + 1)
})

test('a quote survives the clipboard, a send and a reload, then selects its source', async ({ page, browserName }) => {
  test.setTimeout(60000)
  if (browserName === 'chromium') await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const recorder = mockRecorder<{ type: string; content?: string }>()
  const { session, input } = await openConversation(page, 'Citation ' + Date.now())
  const source = page.locator('[data-quote-source]').first()
  await expect(source).toBeVisible()
  const messageId = await source.getAttribute('data-quote-source')
  const sessionId = await source.getAttribute('data-session')
  const prompt = 'Literal 〔quote-1〕 and real quote ' + Date.now()
  await input.fill(prompt)
  await input.press('End')
  await source.click()
  const text = await source.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    return range.toString()
  })
  await expect(page.getByRole('button', { name: 'Quote Enter' })).toBeVisible()
  await page.keyboard.press('Enter')
  const chip = input.locator('[data-citation]')
  await expect(chip).toHaveCount(1)
  await page.keyboard.press('Shift+ArrowLeft')
  await expect(input.locator('[data-chip-selected] [data-citation]')).toHaveCount(1)
  await page.keyboard.press('ControlOrMeta+x')
  if (browserName === 'chromium') {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('“' + text + '”')
  }
  await expect(chip).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+v')
  await expect(chip).toHaveCount(1)
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Copy quote' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Open source' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Open source' })).toBeHidden()
  await expect(input).toBeFocused()
  await input.press('ArrowRight')
  await input.press('Enter')
  const sent = await recorder.waitFor(r => r.type === 'sendMessage' && !!r.content?.includes(prompt))
  expect(sent.content).toContain('[Assistant citations v2]')
  expect(sent.content).toContain('〔quote-2〕 current {')
  expect(sent.content).not.toContain('read-session.py')
  expect(sent.content).toContain(JSON.stringify(text))
  expect(sent.content).toContain(messageId)
  expect(sent.content).toContain(sessionId)
  await session.waitForAssistantMessageCount(2, 15000)
  await page.reload()
  const bubble = page.getByTestId('message-user').filter({ hasText: prompt })
  await expect(bubble).not.toContainText('Assistant citations')
  await expect(bubble.locator('[data-citation]')).toHaveCount(1)
  // The message's Copy action preserves the entire bubble, not just its quote.
  await bubble.locator('[data-citation]').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy', exact: true }).click()
  if (browserName === 'chromium') {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('“' + text + '”')
    const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0].getType('text/html')).text())
    expect(html).not.toContain(sessionId!)
    expect(html).not.toContain(messageId!)
  }
  await input.click()
  await input.press('ControlOrMeta+v')
  await expect(input).toContainText(prompt)
  await expect(chip).toHaveCount(1)
  await chip.click()
  await page.getByRole('button', { name: 'Open source' }).click()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(text)
  await input.click()
  await input.press('ControlOrMeta+a')
  await input.press('Backspace')
  await bubble.locator('[data-citation]').click()
  await expect(page.getByRole('button', { name: 'Copy quote' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(bubble.locator('[data-citation]')).toBeFocused()
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Copy quote' }).click()
  await expect(page.getByRole('button', { name: 'Quote copied' })).toBeVisible()
  await page.getByRole('button', { name: 'Open source' }).click()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(text)
  await input.click()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('')
  await page.getByTestId('agent-breadcrumb').click()
  const home = page.getByTestId('home-message-input')
  await home.click()
  await page.keyboard.press('ControlOrMeta+v')
  await expect(home.locator('[data-citation]')).toHaveCount(1)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByTestId('message-list')).toBeVisible()
  await session.waitForResponse(15000)
  await expect(page.locator('[data-quote-source]').first()).not.toHaveAttribute('data-session', sessionId!)
  // The new session's optimistic row is replaced once the first response lands.
  await page.reload()
  await page.getByTestId('message-user').locator('[data-citation]').first().click()
  await page.getByRole('button', { name: 'Open source' }).click()
  await expect(source).toHaveAttribute('data-session', sessionId!)
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(text)
})

test('securing a key inside a quote replaces the whole chip and keeps the surrounding draft', async ({ page }) => {
  test.setTimeout(60000)
  const { input } = await openConversation(page, 'Quoted key ' + Date.now())
  const key = ['sk-', 'SyntheticOnly0123456789ABCDEfGHIjklmnop'].join('')
  const text = 'This key is beyond the end of the visible chip, here it is ' + key
  const source = { version: 1, agentSlug: 'piper', sessionId: 's', messageId: 'm', start: 0, end: text.length, before: 0, after: 0 }
  const marker = '[[citation:' + encodeURIComponent(JSON.stringify(source)) + '|' + encodeURIComponent(text) + ']]'
  await input.fill('Check this ')
  await input.press('End')
  await input.evaluate((element, { marker, text }) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', '<span data-chip="' + marker + '">' + text + '</span>')
    clipboardData.setData('text/plain', text)
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  }, { marker, text })
  const chip = input.getByTestId('potential-secret').locator('[data-citation]')
  await expect(chip).toHaveCSS('outline-style', 'dotted')
  await page.getByRole('button', { name: 'Replace quote with saved key' }).click()
  const dialog = page.getByRole('dialog', { name: 'Send key securely' })
  await expect(dialog.getByLabel('Secret value')).toHaveValue(key)
  await dialog.getByLabel('Key name').fill('Pilot key')
  await dialog.getByRole('button', { name: 'Save securely' }).click()
  await expect(input.getByTestId('secured-secret')).toBeVisible()
  await expect(input).toContainText('Check this')
  await expect(input).not.toContainText(key)
  await expect(input.locator('[data-citation]')).toHaveCount(0)
})
