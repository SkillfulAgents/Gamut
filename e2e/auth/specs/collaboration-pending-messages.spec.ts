import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { SessionPage } from '../../pages/session.page'

async function signUp(context: BrowserContext, name: string, email: string) {
  const response = await context.request.post('/api/auth/sign-up/email', {
    data: { name, email, password: 'MessageTesting123!' },
  })
  expect(response.ok()).toBe(true)
  const { user } = await response.json()
  expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBe(true)
  return user.id as string
}

async function sharedSession(page: Page, member: BrowserContext, stamp: number) {
  await signUp(page.context(), 'Olive Owner', `pending-owner-${stamp}@example.test`)
  const author = await signUp(member, 'Morgan Member', `pending-member-${stamp}@example.test`)
  const created = await page.request.post('/api/agents', { data: { name: `Shared queue ${stamp}` } })
  expect(created.ok()).toBe(true)
  const { slug } = await created.json()
  const api = '/api/agents/' + slug
  const access = await page.request.post(api + '/access', { data: { userId: author, role: 'user' } })
  expect(access.ok()).toBe(true)
  const session = await page.request.post(api + '/sessions', { data: { message: 'Plan the launch' } })
  expect(session.ok()).toBe(true)
  const { id } = await session.json()
  const url = `/agents/${slug}/sessions/${id}`
  const endpoint = '/api' + url
  const sender = await member.newPage()
  return { slug, url, endpoint, author, sender }
}

test('a viewer who missed the send sees the real queue, and only the sender can recover a discard', async ({ page, browser, baseURL }) => {
  test.setTimeout(90_000)
  const stamp = Date.now()
  const member = await browser.newContext({ baseURL })
  try {
    const { slug, url, endpoint, author, sender } = await sharedSession(page, member, stamp)
    const otherWindow = await member.newPage()
    const composer = new SessionPage(sender)
    const sameAccount = new SessionPage(otherWindow)
    await Promise.all([sender, otherWindow, page].map(async (tab) => {
      await tab.goto(url)
      await new SessionPage(tab).waitForResponse(45_000)
    }))
    await page.goto('/agents/' + slug)
    await expect(page.getByTestId('message-list')).toHaveCount(0)
    // The owner cannot receive an echo, including on reconnect. The
    // messages page is the only way for that window to learn of the send.
    await page.route('**/sessions/*/stream*', (route) => route.fulfill({ status: 204 }))

    await composer.sendMessage('Please work very slowly on the plan')
    await expect(composer.getStopButton()).toBeVisible()
    const text = 'Double-check the timeline, hold until cancelled'
    await composer.sendMessage(text)
    await expect(sender.getByTestId('queued-user-message')).toContainText(text)
    await expect(otherWindow.getByTestId('queued-user-message')).toContainText(text)
    await page.goto(url)
    const peer = page.getByTestId('peer-user-message')
    await expect(peer).toContainText(text)
    await expect(peer).toContainText('Queued')
    await expect(peer.getByRole('button', { name: 'Cancel' })).toHaveCount(0)
    await expect(page.getByTestId('message-user').filter({ hasText: text })).toHaveCount(1)

    const snapshot = await (await page.request.get(endpoint + '/messages?limit=300')).json()
    expect(snapshot.pendingMessages).toMatchObject([{ content: text, queued: true, sender: { id: author, name: 'Morgan Member' } }])
    const uuid = snapshot.pendingMessages[0].uuid
    const takeBack = endpoint + '/queued-messages/' + uuid
    expect(await (await page.request.delete(takeBack)).json()).toEqual({ cancelled: false })
    // A stale recovery cannot cancel a message that is still queued.
    expect(await (await member.request.delete(takeBack + '?discarded=true')).json()).toEqual({ cancelled: false })
    expect((await (await member.request.get(endpoint + '/messages?limit=300')).json()).pendingMessages).toHaveLength(1)

    // Stop with both sender windows away. Only the sender can see the
    // unsent text on refresh. Two concurrent returns may restore it once.
    await Promise.all([sender.goto('about:blank'), otherWindow.goto('about:blank')])
    expect((await page.request.post(endpoint + '/interrupt', { data: { scope: 'turn' } })).ok()).toBe(true)
    await expect.poll(async () => (await (await member.request.get(endpoint + '/messages?limit=300')).json()).pendingMessages)
      .toMatchObject([{ uuid, discarded: true }])
    const ownerRead = await (await page.request.get(endpoint + '/messages?limit=300')).json()
    expect(ownerRead.pendingMessages).toEqual([])
    expect(await (await page.request.delete(takeBack + '?discarded=true')).json()).toEqual({ cancelled: false })
    await Promise.all([sender.goto(url), otherWindow.goto(url), page.reload()])
    await expect.poll(async () => (await Promise.all([
      composer.getMessageInput().innerText(), sameAccount.getMessageInput().innerText(),
    ])).map((value) => value.trim()).sort(), { timeout: 15_000 }).toEqual(['', text])
    await expect(page.getByTestId('message-input')).toHaveText('')
    for (const tab of [sender, otherWindow, page]) {
      await expect(tab.getByTestId('message-user').filter({ hasText: text })).toHaveCount(0)
    }
    expect((await (await member.request.get(endpoint + '/messages?limit=300')).json()).pendingMessages).toEqual([])
    expect(await (await member.request.delete(takeBack + '?discarded=true')).json()).toEqual({ cancelled: false })
  } finally {
    await member.close()
  }
})

test('identical messages from two people stay separate while one POST is still in the browser', async ({ page, browser, baseURL }) => {
  test.setTimeout(90_000)
  const member = await browser.newContext({ baseURL })
  const release = Promise.withResolvers<void>()
  try {
    const { url, endpoint, sender, author } = await sharedSession(page, member, Date.now())
    const owner = new SessionPage(page)
    const teammate = new SessionPage(sender)
    await Promise.all([page.goto(url), sender.goto(url)])
    await Promise.all([owner.waitForResponse(45_000), teammate.waitForResponse(45_000)])
    await teammate.sendMessage('Please work very slowly on the presentation')
    await expect(owner.getStopButton()).toBeVisible()
    const text = 'Include the footnotes, hold until cancelled'
    const messages = endpoint + '/messages'
    await page.route('**' + messages, async (route) => {
      if (route.request().method() === 'POST') await release.promise
      await route.continue()
    })
    await owner.sendMessage(text)
    await expect(page.getByTestId('pending-user-message')).toContainText('Sending')
    await teammate.sendMessage(text)
    await expect(sender.getByTestId('queued-user-message')).toContainText(text)
    // The other person's echo must not consume my anonymous copy.
    await expect(page.getByTestId('peer-user-message').filter({ hasText: text })).toHaveCount(1)
    await expect(owner.getUserMessages().filter({ hasText: text })).toHaveCount(2)
    await expect(page.getByTestId('cancel-queued-message')).toHaveCount(0)
    release.resolve()
    for (const tab of [page, sender]) {
      await expect(tab.getByTestId('queued-user-message')).toContainText(text)
      await expect(tab.getByTestId('peer-user-message')).toContainText(text)
      await expect(tab.getByTestId('cancel-queued-message')).toHaveCount(1)
      await expect(tab.getByTestId('message-user').filter({ hasText: text })).toHaveCount(2)
    }
    const read = async () => (await (await page.request.get(messages + '?limit=300')).json()).pendingMessages
    const [theirs, mine] = await read()
    expect(theirs.sender.id).toBe(author)
    expect(mine.sender.id).not.toBe(author)
    expect(mine.uuid).not.toBe(theirs.uuid)
    await page.getByTestId('cancel-queued-message').click()
    await expect(owner.getMessageInput()).toHaveText(text)
    await expect(teammate.getMessageInput()).toHaveText('')
    await expect(sender.getByTestId('peer-user-message')).toHaveCount(0)
    expect(await read()).toMatchObject([{ uuid: theirs.uuid }])
    for (const tab of [page, sender]) {
      await expect(tab.getByTestId('message-user').filter({ hasText: text })).toHaveCount(1)
    }
  } finally {
    release.resolve()
    await member.close()
  }
})
