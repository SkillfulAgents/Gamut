import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { timestampedUploadNamePattern } from '../../helpers/upload-filename'
import { mockRecorder } from '../../helpers/mock-recorder'
import { AppPage } from '../../pages/app.page'

interface Person {
  id: string
  name: string
  email: string
  context: BrowserContext
}
interface Notification {
  type: string
  title: string
  body: string
  sessionId: string
}

async function threadNotices(request: APIRequestContext): Promise<string[]> {
  const response = await request.get('/api/notifications')
  expect(response.ok()).toBeTruthy()
  const { items } = (await response.json()) as { items: Notification[] }
  return items
    .filter((item) => item.type === 'session_mention' && item.title.endsWith('replied in a thread'))
    .map((item) => item.title)
}

async function openSession(page: Page, slug: string, sessionId: string) {
  const app = new AppPage(page)
  await app.goto()
  // A cold dev server compiles the app on the first load.
  await app.waitForAppLoaded(60_000)
  await page.goto(`/agents/${slug}/sessions/${sessionId}`)
  await expect(page.getByTestId('message-input')).toBeVisible({ timeout: 15_000 })
}

test('a mention can be answered in a thread that tells everyone in it, stays out of the transcript, and can be shared with the agent', async ({
  browser,
  page,
  baseURL,
}) => {
  test.setTimeout(150_000)
  const stamp = Date.now()
  const contexts: BrowserContext[] = []
  const people: Person[] = []
  try {
    for (const [index, name] of [`West W${stamp}`, `Graham G${stamp}`].entries()) {
      const context = index === 0 ? page.context() : await browser.newContext({ baseURL })
      if (index > 0) contexts.push(context)
      const email = `threads-${stamp}-${index}@example.test`
      const response = await context.request.post('/api/auth/sign-up/email', {
        data: { name, email, password: 'CollaborationTesting123!' },
      })
      expect(response.ok()).toBeTruthy()
      const { user } = await response.json()
      people.push({ id: user.id, name, email, context })
      expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
    }
    const [west, graham] = people

    const created = await page.request.post('/api/agents', { data: { name: `Threads ${stamp}` } })
    expect(created.ok()).toBeTruthy()
    const agent = (await created.json()) as { slug: string }
    const endpoint = `/api/agents/${agent.slug}`
    expect(
      (await page.request.post(`${endpoint}/access`, { data: { userId: graham.id, role: 'user' } })).status(),
    ).toBe(201)
    const session = await page.request.post(`${endpoint}/sessions`, { data: { message: 'Draft the launch plan' } })
    expect(session.ok()).toBeTruthy()
    const { id: sessionId } = (await session.json()) as { id: string }

    await openSession(page, agent.slug, sessionId)
    await expect(page.getByTestId('message-assistant').first()).toBeVisible({ timeout: 30_000 })

    // West tags Graham: a notify-only message, which can take a thread.
    const input = page.getByTestId('message-input')
    await input.click()
    await input.pressSequentially(`@G${stamp}`)
    await page.keyboard.press('Enter')
    await input.pressSequentially('can you check the pricing section?')
    await page.keyboard.press('Enter')
    const westMessage = page.getByTestId('message-user').filter({ hasText: 'can you check the pricing section?' })
    await expect(westMessage.locator('[data-notify-only]')).toBeVisible({ timeout: 15_000 })
    const assistantReplies = await page.getByTestId('message-assistant').count()

    // Graham answers in a thread, without tagging West again.
    const grahamPage = await graham.context.newPage()
    await openSession(grahamPage, agent.slug, sessionId)
    const grahamMessage = grahamPage
      .getByTestId('message-user')
      .filter({ hasText: 'can you check the pricing section?' })
    await grahamMessage.hover()
    await grahamMessage.getByTestId('reply-in-thread').click()
    const grahamThread = grahamPage.getByTestId('side-panel')
    await expect(grahamThread.getByText('New thread', { exact: true })).toBeVisible()
    await expect(grahamThread.getByTestId('thread-parent')).toContainText('can you check the pricing section?')
    await expect(grahamThread.getByTestId('thread-reply')).toHaveCount(0)
    await expect(grahamThread.getByTestId('thread-reply-input')).toBeFocused()
    await expect(grahamThread.getByTestId('thread-reply-input').locator('[data-chip]')).toHaveCount(0)
    await grahamThread
      .getByTestId('thread-reply-input')
      .pressSequentially('Looks good, but the annual price is off by $10')
    await grahamPage.keyboard.press('Enter')
    await expect(grahamThread.getByTestId('thread-reply')).toHaveCount(1)
    await expect(grahamThread.getByTestId('thread-reply-input')).toHaveText('')

    // West hears of it, and the row under the message appears live.
    await expect.poll(() => threadNotices(page.request)).toEqual([`${graham.name} replied in a thread`])
    const westSummary = westMessage.getByTestId('thread-summary')
    await expect(westSummary).toContainText('1 thread', { timeout: 15_000 })

    // Opening main alone must leave the teammate reply unread. A stored
    // inbox link opens the correct discussion even after a fresh page load.
    await expect(westSummary).toContainText('1 unread')
    await page.goto('/notifications')
    await page.getByText(`${graham.name} replied in a thread`, { exact: true }).click()
    await expect(page.getByTestId('thread-tray').locator('[data-thread-target]')).toContainText('annual price')
    await expect(westSummary).not.toContainText('1 unread')
    await page.getByRole('button', { name: 'Close thread panel' }).click()
    await westSummary.click()
    const westThread = page.getByTestId('side-panel')
    await expect(westThread.getByTestId('thread-reply')).toContainText('annual price is off by $10')
    const draft = westThread.getByTestId('thread-reply-input')
    await draft.fill('Keep this draft')
    await input.click()
    await expect(draft).toBeVisible()
    await westThread.getByRole('button', { name: 'Back to threads' }).click()
    await page.getByTestId('thread-row').click()
    await expect(draft).toHaveText('Keep this draft')
    await draft.click()
    await draft.press('ControlOrMeta+a')
    await draft.press('Backspace')
    await expect(draft).toHaveText('')
    await draft.pressSequentially('Good catch, thanks')
    await expect(draft).toHaveText('Good catch, thanks')
    await expect(grahamThread.getByTestId('typing-indicator')).toBeVisible()
    await expect(grahamPage.getByTestId('message-list').getByTestId('typing-indicator')).toHaveCount(0)
    await expect(westThread.getByTestId('typing-indicator')).toHaveCount(0)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      '**/threads/*/replies',
      async (route) => {
        await gate
        await route.continue()
      },
      { times: 1 },
    )
    const posted = page.waitForRequest((request) => request.url().endsWith('/replies') && request.method() === 'POST')
    await page.keyboard.press('Enter')
    await posted
    await draft.fill('A separate thought')
    release()
    await expect(grahamThread.getByTestId('typing-indicator')).toHaveCount(0)
    await expect(westThread.getByTestId('thread-reply')).toHaveCount(2)
    await expect(draft).toHaveText('A separate thought')
    await expect.poll(() => threadNotices(graham.context.request)).toEqual([`${west.name} replied in a thread`])
    await expect(grahamThread.getByTestId('thread-reply')).toHaveCount(2, { timeout: 15_000 })
    await expect(grahamMessage.getByTestId('thread-summary')).toContainText('1 thread')

    // None of it reached the agent: no turn ran, nothing joined the transcript.
    await expect(page.getByTestId('message-assistant')).toHaveCount(assistantReplies)
    const transcript = async () => {
      const { messages } = (await (
        await page.request.get(`${endpoint}/sessions/${sessionId}/messages?limit=50`)
      ).json()) as { messages: Array<{ content?: { text?: string } }> }
      return messages.map((message) => message.content?.text ?? '').join('\n')
    }
    expect(await transcript()).not.toContain('annual price is off by $10')

    await page.screenshot({ path: test.info().outputPath('thread-drawer.png') })

    await westThread.getByRole('button', { name: 'Reply in main' }).click()
    await expect(input.locator('[data-thread-reference]')).toHaveCount(1)
    await expect(input).not.toContainText('annual price is off')
    const link = input.locator('[data-thread-reference]')
    await expect(link).toContainText('can you check the pricing section?')
    await expect(link).not.toContainText(/Through|Attached|Good catch/)
    await grahamThread.getByTestId('thread-reply-input').fill('Update before send')
    await grahamPage.keyboard.press('Enter')
    await expect(westSummary).toContainText('1 thread')
    await expect(grahamMessage.getByTestId('thread-summary')).toContainText('1 thread')
    await expect(grahamThread.getByTestId('thread-reply')).toHaveCount(3)
    await expect(link).not.toContainText('Newer replies excluded')
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await input.locator('[data-thread-reference]').screenshot({
        path: test.info().outputPath(`live-draft-${colorScheme}.png`),
        animations: 'disabled',
      })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    // A saved multiplayer session can outlive its container. This used to
    // leave a healthy-looking transcript that rejected the next send.
    expect((await page.request.post(endpoint + '/stop')).ok()).toBeTruthy()
    await input.press('End')
    await input.pressSequentially('Check this discussion')
    await page.locator('form', { has: input }).getByTestId('send-button').click()
    await expect.poll(transcript, { timeout: 15_000 }).toContain('[Shared thread v2]')
    const sent = await transcript()
    expect(sent).toContain('Check this discussion')
    expect(sent).toContain('"discussionId"')
    expect(sent).not.toContain('throughMessageUuid')
    expect(sent).not.toContain('Update before send')
    expect(sent).not.toContain('annual price is off by $10')
    await expect(page.getByTestId('message-assistant')).toHaveCount(assistantReplies + 1, { timeout: 30_000 })
    // Reuse the original posted reference after another participant adds a reply.
    const recorder = mockRecorder<{ type: string; agentSlug: string; proxyToken?: string }>({
      defaultDataDir: '.e2e-data-auth',
      subdir: 'collaboration',
    })
    const proxyToken = recorder
      .read()
      .findLast((r) => r.type === 'container_start' && r.agentSlug === agent.slug)?.proxyToken
    expect(proxyToken).toBeTruthy()
    const card = JSON.parse(sent.split('[Shared thread v2]\n')[1].split('\n')[0])
    const path = '/api/x-agent/sessions/' + sessionId + '/side-chat-references/' + card.messageUuid
    const headers = { Authorization: 'Bearer ' + proxyToken }
    expect((await page.request.get(path)).status()).toBe(401)
    const read = await page.request.get(path, { headers })
    expect(read.status()).toBe(200)
    const discussion = await read.json()
    expect(discussion).toMatchObject({
      kind: 'thread',
      turns: [
        { sender: graham.name, text: expect.stringContaining('annual price is off') },
        { sender: west.name, text: 'Good catch, thanks' },
        { sender: graham.name, text: 'Update before send' },
      ],
    })
    await grahamThread.getByTestId('thread-reply-input').fill('Update after sharing')
    await grahamPage.keyboard.press('Enter')
    await expect(grahamThread.getByTestId('thread-reply')).toHaveCount(4)
    const refreshed = await (await page.request.get(path, { headers })).json()
    expect(refreshed.turns.at(-1).text).toBe('Update after sharing')
    await expect(page.getByTestId('message-assistant')).toHaveCount(assistantReplies + 1)
    await page.reload()
    const postedCard = page.getByTestId('message-user').locator('[data-thread-reference]')
    await expect(postedCard).toContainText('can you check the pricing section?')
    await expect(postedCard).not.toContainText(/Through|Attached|excluded|Update after sharing/)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await postedCard.screenshot({
        path: test.info().outputPath('live-card-' + colorScheme + '.png'),
        animations: 'disabled',
      })
    }
    await postedCard.getByRole('button').click()
    await expect(westThread.getByTestId('thread-reply')).toHaveCount(4)
    await expect(westThread.getByTestId('thread-reply').last()).toContainText('Update after sharing')
  } finally {
    for (const context of contexts) await context.close()
  }
})

test('thread draft keeps later files across a delayed send, failure, retry and reopening', async ({ page }) => {
  test.setTimeout(90_000)
  const stamp = Date.now()
  const user = await page.request.post('/api/auth/sign-up/email', {
    data: { name: 'Sam', email: `attachments-${stamp}@example.test`, password: 'CollaborationTesting123!' },
  })
  expect(user.ok()).toBeTruthy()
  expect((await page.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
  const agent = await page.request.post('/api/agents', { data: { name: `Files ${stamp}` } })
  expect(agent.ok()).toBeTruthy()
  const { slug } = await agent.json()
  const session = await page.request.post(`/api/agents/${slug}/sessions`, { data: { message: 'Check the pilot plan' } })
  expect(session.ok()).toBeTruthy()
  const { id } = await session.json()
  await openSession(page, slug, id)
  const source = page.getByTestId('message-user').first()
  await source.hover()
  await source.getByTestId('reply-in-thread').click()
  const panel = page.getByTestId('side-panel')
  const input = panel.getByTestId('thread-reply-input')
  const reopen = async () => {
    await panel.getByRole('button', { name: 'Close thread panel' }).click()
    await expect(panel).toHaveCount(0)
    await source.getByTestId('thread-summary').click()
    await expect(input).toBeVisible()
  }
  await input.fill('Start discussion')
  await input.press('Enter')
  await expect(panel.getByTestId('thread-reply')).toHaveCount(1)
  await expect(input).toHaveText('')
  const attach = async (name: string) => {
    await panel.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
      name,
      mimeType: 'text/plain',
      buffer: Buffer.from(name),
    })
    await expect(panel.locator(`[data-testid="attachment-preview"][data-attachment-name="${name}"]`)).toHaveAttribute(
      'data-attachment-status',
      'done',
    )
  }
  const chips = panel.getByTestId('attachment-preview')
  await attach('first.txt')
  await input.fill('First reply')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/threads/*/replies',
    async (route) => {
      await gate
      await route.continue()
    },
    { times: 1 },
  )
  const pending = page.waitForRequest((req) => req.url().endsWith('/replies') && req.method() === 'POST')
  await input.press('Enter')
  await pending
  try {
    await input.fill('Second reply')
    await attach('second.txt')
    await reopen()
    await expect(chips).toHaveCount(2)
  } finally {
    release()
  }
  await expect(panel.getByTestId('thread-reply')).toHaveCount(2)
  await expect(chips).toHaveCount(1)
  await expect(chips).toHaveAttribute('data-attachment-name', 'second.txt')
  await expect(input).toHaveText('Second reply')
  const sent = panel.getByTestId('thread-reply').last()
  await expect(sent).toContainText(timestampedUploadNamePattern('first.txt'))
  await expect(sent).not.toContainText(timestampedUploadNamePattern('second.txt'))

  // A failed POST leaves the saved upload in place for another attempt.
  await page.route('**/threads/*/replies', (route) => route.fulfill({ status: 503 }), { times: 1 })
  const failed = page.waitForResponse((res) => res.url().endsWith('/replies') && res.status() === 503)
  await input.press('Enter')
  const failedBody = (await failed).request().postDataJSON()
  await expect(page.getByText(/Could not confirm delivery/)).toBeVisible()
  await reopen()
  await expect(chips).toHaveCount(1)
  await expect(input).toHaveText('Second reply')
  const retry = page.waitForRequest((req) => req.url().endsWith('/replies') && req.method() === 'POST')
  await input.press('Enter')
  expect((await retry).postDataJSON()).toEqual({ ...failedBody, recoverRequest: true })
  await expect(panel.getByTestId('thread-reply')).toHaveCount(3)
  await expect(sent).toContainText(timestampedUploadNamePattern('second.txt'))
  await expect(sent).not.toContainText(timestampedUploadNamePattern('first.txt'))
  await expect(chips).toHaveCount(0)
  await expect(input).toHaveText('')

  // The server saves the reply but the response never reaches this tab.
  await attach('lost.txt')
  await input.fill('Persist once')
  await page.route('**/threads/*/replies', async route => {
    const saved = await route.fetch()
    expect(saved.status()).toBe(201)
    await route.abort()
  }, { times: 1 })
  const lost = page.waitForEvent('requestfailed', req => req.url().endsWith('/replies'))
  await input.press('Enter')
  const original = (await lost).postDataJSON()
  const next = await page.context().newPage()
  await page.close()
  await openSession(next, slug, id)
  await next.getByTestId('message-user').first().getByTestId('thread-summary').click()
  const reopened = next.getByTestId('side-panel')
  await expect(reopened.getByTestId('thread-reply')).toHaveCount(4)
  await reopened.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
    name: 'lost.txt', mimeType: 'text/plain', buffer: Buffer.from('lost.txt'),
  })
  await expect(reopened.getByTestId('attachment-preview')).toHaveAttribute('data-attachment-status', 'done')
  const field = reopened.getByTestId('thread-reply-input')
  await field.fill('Persist once')
  const recovered = next.waitForResponse(res => res.url().endsWith('/replies') && res.request().method() === 'POST')
  await field.press('Enter')
  const response = await recovered
  expect(response.status()).toBe(200)
  const body = response.request().postDataJSON()
  expect(body.requestId).toBe(original.requestId)
  expect(body.text).not.toBe(original.text)
  await expect(field).toHaveText('')
  await expect(reopened.getByTestId('thread-reply')).toHaveCount(4)
})
