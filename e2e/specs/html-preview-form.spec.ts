/**
 * An agent's html preview with a form gets the app's Send to agent and Add to reply buttons. The
 * 'html preview form' mock scenario renders a lead-triage form whose page also keeps posting
 * values on its own, which must never reach the chat.
 */
import { test, expect } from '@playwright/test'
import { AppPage } from '../pages/app.page'
import { SessionPage } from '../pages/session.page'
import { createAgent, createSession, gotoAgentSession, openAgentSession, waitForSessionIdle } from '../helpers/agents'

test('an open HTML fence draws in place before the reply is saved', async ({ page, request }, testInfo) => {
  const agent = await createAgent(request, `Streaming Chart ${testInfo.workerIndex}-${Date.now()}`)
  const session = await createSession(request, agent, 'Set up a chart')
  await waitForSessionIdle(request, agent, session)

  // Deliver the two deltas on demand so the assertions can inspect the open fence at either pace.
  await page.addInitScript((sessionId) => {
    const NativeEventSource = EventSource
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        if (this.url.endsWith(`/sessions/${sessionId}/stream`)) {
          Object.assign(window, { chartStream: this })
        }
      }
    }
  }, session.id)
  await gotoAgentSession(page, agent, session)
  const stream = await page.waitForFunction(() => {
    const source = (window as Window & { chartStream?: EventSource }).chartStream
    if (source?.readyState === EventSource.OPEN) return source
  })
  await stream.evaluate(source => {
    source!.close()
    source!.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'stream_start' }) }))
  })
  const append = (text: string) => stream.evaluate((source, delta) => {
    source!.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'stream_delta', text: delta }) }))
  }, text)

  await append('```html\n<form><input name="note"></form><script>document.body.dataset.initialized="yes"</script><svg><text y="20">First bar</text>')
  const preview = page.frameLocator('iframe[title="HTML preview"]')
  await expect(preview.getByText('First bar')).toBeVisible()
  await expect(preview.locator('body')).toHaveAttribute('inert', '')
  await expect(preview.locator('body')).not.toHaveAttribute('data-initialized', 'yes')
  await expect(page.getByTestId('html-form-bar')).toHaveCount(0)
  await expect(page.locator('pre code.language-html')).toHaveCount(0)

  // A document property survives only if appending, closing and settling the fence kept the frame loaded.
  await preview.locator('body').evaluate(body => { body.dataset.firstPaint = 'seen' })
  await append('<text y="40">Second bar</text></svg><span style="position:absolute;top:360px">Legend</span>\n```\n\nMore to come')
  await expect(preview.getByText('Second bar')).toBeVisible()
  await expect(preview.locator('body')).toHaveAttribute('data-first-paint', 'seen')
  await expect.poll(() => page.locator('iframe[title="HTML preview"]').evaluate(frame => frame.clientHeight)).toBeGreaterThan(360)
})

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
