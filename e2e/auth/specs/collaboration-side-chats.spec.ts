import { notificationPath } from '../../../src/shared/lib/notifications/notification-destination'
import { buildDeclarativePushPayload } from '../../../src/shared/lib/notifications/push/push-payload'
import { appendMentions } from '../../../src/shared/lib/utils/mentions'
import { mockRecorder } from '../../helpers/mock-recorder'
import { timestampedUploadNamePattern } from '../../helpers/upload-filename'
import { randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { AppPage } from '../../pages/app.page'

async function joinedThreads(actor: APIRequestContext, path: string) {
  const response = await actor.get(path + '/threads')
  expect(response.ok()).toBeTruthy()
  const { threads } = await response.json() as { threads: {
    discussionId: string
    childId?: string
    agentUnreadCount?: number
    lastAgentMessageUuid?: string
    replyCount: number
  }[] }
  return threads.flatMap(thread => thread.childId ? [{ ...thread, childId: thread.childId }] : [])
}

interface Person {
  id: string
  name: string
  email: string
  context: BrowserContext
}

function proxyTokenFor(agentSlug: string) {
  const recorder = mockRecorder<{ type: string; agentSlug: string; proxyToken?: string }>({
    defaultDataDir: '.e2e-data-auth',
    subdir: 'collaboration',
  })
  const token = recorder.read().findLast((r) => r.type === 'container_start' && r.agentSlug === agentSlug)?.proxyToken
  expect(token).toBeTruthy()
  return token
}

async function openSession(page: Page, slug: string, sessionId: string) {
  const app = new AppPage(page)
  await app.goto()
  // A cold dev server compiles the app on the first load.
  await app.waitForAppLoaded(60_000)
  await page.goto(`/agents/${slug}/sessions/${sessionId}`)
  await expect(page.getByTestId('message-input')).toBeVisible({ timeout: 15_000 })
}

async function setupTeam(
  browser: Browser,
  page: Page,
  baseURL: string | undefined,
  contexts: BrowserContext[],
  names: string[],
  agentName?: string,
) {
  const stamp = Date.now()
  const people: Person[] = []
  for (const [index, name] of names.entries()) {
    const context = index === 0 ? page.context() : await browser.newContext({ baseURL })
    if (index > 0) contexts.push(context)
    const email = `side-chats-${stamp}-${index}@example.test`
    const response = await context.request.post('/api/auth/sign-up/email', {
      data: { name, email, password: 'CollaborationTesting123!' },
    })
    expect(response.ok()).toBeTruthy()
    const { user } = await response.json()
    people.push({ id: user.id, name, email, context })
    expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
  }
  const graham = people[1]

  const created = await page.request.post('/api/agents', { data: { name: agentName ?? `Scout ${stamp}` } })
  expect(created.ok()).toBeTruthy()
  const agent = (await created.json()) as { slug: string; name: string }
  const endpoint = `/api/agents/${agent.slug}`
  expect((await page.request.post(`${endpoint}/access`, { data: { userId: graham.id, role: 'user' } })).status()).toBe(
    201,
  )
  const session = await page.request.post(`${endpoint}/sessions`, { data: { message: 'Draft the launch plan' } })
  expect(session.ok()).toBeTruthy()
  const { id: sessionId } = (await session.json()) as { id: string }

  return { people, agent, sessionId, endpoint }
}

test('teammates open an agent reply, send and share a scoped side chat', async ({ browser, page, baseURL }) => {
  test.setTimeout(150_000)
  const contexts: BrowserContext[] = []
  try {
    const {
      people: [west, graham],
      agent,
      sessionId,
      endpoint,
    } = await setupTeam(browser, page, baseURL, contexts, ['West', 'Graham'], 'Scout')
    await openSession(page, agent.slug, sessionId)
    await expect(page.getByTestId('message-assistant').first()).toBeVisible({ timeout: 30_000 })
    const other = await graham.context.newPage()
    await openSession(other, agent.slug, sessionId)
    const path = endpoint + '/sessions/' + sessionId
    const root = endpoint + '/sessions'
    const errors: string[] = []
    for (const tab of [page, other]) {
      tab.on('pageerror', (e) => errors.push(e.message))
      tab.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/sessions/')) errors.push(r.status() + ' ' + r.url())
      })
    }
    const start = page.getByTestId('message-assistant').first().getByTestId('reply-in-thread')
    await start.hover()
    await start.click()
    const panel = page.getByTestId('side-panel')
    const input = panel.getByTestId('thread-reply-input')
    await expect(input).toBeVisible()
    expect((await joinedThreads(page.request, path))).toEqual([])
    await expect(panel.getByRole('heading', { name: 'New thread' })).toBeVisible()
    await expect(input.locator('[data-chip]')).toContainText(agent.name)
    await expect(panel.getByTestId('send-button')).toBeDisabled()
    await input.fill('')
    await expect(input.locator('[data-chip]')).toHaveCount(0)
    await panel.getByRole('button', { name: 'Close thread panel' }).click()
    await start.click()
    await expect(input).toBeVisible()
    await expect(input.locator('[data-chip]')).toHaveCount(0)
    await input.fill('How should we measure activation?')
    await input.press('Enter')
    await expect(panel.getByTestId('thread-reply')).toContainText('measure activation')
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(0)
    expect((await joinedThreads(page.request, path))).toEqual([])
    await panel.getByRole('button', { name: 'Thread model' }).hover()
    await expect(page.getByText('Inherited from main when this thread started.').first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel.getByTestId('reply-in-thread')).toHaveCount(0)
    await expect(panel).not.toContainText('Draft the launch plan')
    await expect(panel).not.toContainText('New request:')
    await expect(other.getByTestId('thread-summary')).toHaveCount(1)
    await expect(other.getByTestId('thread-summary')).toHaveText(/1 thread/)
    await other.getByTestId('thread-summary').click()
    const second = other.getByTestId('side-panel')
    await expect(second.getByTestId('thread-reply')).toContainText(west.name.split(' ')[0])
    await expect(second.getByRole('button', { name: /Model and effort/ })).toHaveCount(0)
    await expect(second.getByTestId('thread-reply-input').locator('[data-chip]')).toHaveCount(0)
    const uploaded = other.waitForResponse((r) => r.url().includes('/upload-file') && r.request().method() === 'POST')
    await second.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
      name: 'baseline.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Pilot baseline'),
    })
    const upload = await uploaded
    expect(upload.url()).toContain(endpoint + '/')
    expect(upload.ok()).toBeTruthy()
    await second.getByTestId('thread-reply-input').fill('@' + agent.name + ' Include a baseline.')
    await expect(panel.getByTestId('typing-names')).toContainText(graham.name)
    await expect(page.getByTestId('typing-indicator')).toHaveCount(1)
    await second.getByTestId('thread-reply-input').press('Enter')
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1, { timeout: 15000 })
    await expect(panel.getByTestId('thread-reply')).toHaveCount(2)
    await expect(panel.getByTestId('thread-reply').last()).toContainText('Include a baseline.')
    await expect(panel.getByTestId('thread-reply').last()).toContainText(timestampedUploadNamePattern('baseline.txt'))
    await expect(panel.getByTestId('thread-reply').last()).toContainText(graham.name.split(' ')[0])
    await expect(panel.getByTestId('thread-reply-input')).toBeVisible()
    // The recipient must be able to open an upload from the other account.
    const attachment = panel.getByTestId('file-pill')
    await expect(attachment).toHaveRole('button')
    await attachment.click()
    const preview = page.getByTestId('file-tab')
    await expect(preview).toContainText(timestampedUploadNamePattern('baseline.txt'))
    await preview.getByTestId('file-tab-close').click()
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1)
    await page.getByRole('button', { name: 'Full screen', exact: true }).click()
    await expect(page).toHaveURL(new RegExp('/sessions/' + sessionId + '$'))
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1)
    await page.getByRole('button', { name: 'Exit full screen' }).click()
    await expect(input).toHaveText('')
    await input.pressSequentially('@Graham')
    await page.getByTestId('mention-menu').getByRole('option').filter({ hasText: graham.name }).click()
    await page.keyboard.type('Thanks!')
    await expect(panel.getByTestId('mention-notify-only-hint')).toBeVisible()
    await input.press('Enter')
    await expect(second.getByTestId('thread-reply')).toHaveCount(3)
    await expect(second.getByTestId('mention-notified')).toBeVisible()
    await expect(panel.getByTestId('mention-notify-only-hint')).toHaveCount(0)
    await expect(second.getByTestId('thread-agent-reply')).toHaveCount(1)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await panel.screenshot({
        path: test.info().outputPath('discussion-' + colorScheme + '.png'),
        animations: 'disabled',
      })
      await panel.getByRole('button', { name: 'Thread model' }).hover()
      await expect(page.getByText('Inherited from main when this thread started.').first()).toBeVisible()
      await panel.screenshot({ path: test.info().outputPath('model-' + colorScheme + '.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await input.hover()
    }
    await page.emulateMedia({ colorScheme: 'light' })
    const linked = (await joinedThreads(page.request, path))[0]
    const { messages } = await (await page.request.get(root + '/' + linked.childId + '/messages')).json()
    expect(messages).toHaveLength(2)
    const lookback = await page.request.get(
      '/api/x-agent/sessions/' + linked.childId + '/side-chat-references/' + messages[0].id,
      {
        headers: { Authorization: 'Bearer ' + proxyTokenFor(agent.slug) },
      },
    )
    expect(lookback.status()).toBe(200)
    const read = await lookback.json()
    expect(read.turns[0].text).toContain('measure activation')
    expect(read.turns.at(-1).text).toContain('Include a baseline.')
    expect(JSON.stringify(read)).not.toContain('Thanks!')
    await panel.getByText('Reply in main').click()
    await expect(panel).toHaveCount(0)
    await expect(page.getByTestId('message-user')).toHaveCount(1)
    await expect(page.locator('[data-thread-reference]')).toHaveCount(1)
    const composer = page.getByTestId('message-input')
    await composer.press('End')
    await composer.pressSequentially('Review this thread')
    await composer.press('Enter')
    const postedLink = page.getByTestId('message-user').locator('[data-thread-reference]')
    await expect(postedLink).toContainText('Thread')
    await expect(postedLink).not.toContainText(/Attached|Through|excluded/)
    const mainMessages = (await (await page.request.get(path + '/messages?limit=50')).json()).messages
    const share = mainMessages.find((m: { content: { text?: string } }) => m.content.text?.includes('[Shared thread v2]'))
    expect(share?.id).toBeTruthy()
    const liveTurns = async () => {
      const response = await page.request.get('/api/x-agent/sessions/' + sessionId + '/side-chat-references/' + share.id, {
        headers: { Authorization: 'Bearer ' + proxyTokenFor(agent.slug) },
      })
      expect(response.status()).toBe(200)
      return (await response.json()).turns as Array<{ uuid: string; text: string }>
    }
    expect(await liveTurns()).toHaveLength(4)
    // Following a notification must open the drawer once, even while the
    // router is still removing the consumed target from the URL.
    const child = (await joinedThreads(page.request, path))[0]
    const target = {
      agentSlug: agent.slug,
      sessionId: child.childId,
      messageUuid: child.lastAgentMessageUuid!,
      threadTarget: { kind: 'agent' as const, parentSessionId: sessionId },
    }
    expect(target.messageUuid).toBeTruthy()
    const push = buildDeclarativePushPayload({
      ...target, notificationId: randomUUID(), type: 'session_mention',
      title: 'Thread reply', body: 'New reply', navigatePath: notificationPath(target),
    }, new URL(page.url()).origin)
    // A slow agent transcript must not trigger a walk through every page
    // of teammate replies while the notification target is still loading.
    const older: string[] = []
    const discussionPath = '**/threads/' + child.discussionId
    await page.route(discussionPath, async route => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({ response, json: { ...body, before: body.replies[0].id } })
    })
    page.on('request', request => {
      if (request.url().includes('/threads/' + child.discussionId + '?before=')) older.push(request.url())
    })
    await page.addInitScript(id => {
      const original = window.fetch
      const ready = new Promise<void>(resolve => window.addEventListener('resume-agent', () => resolve(), { once: true }))
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url.includes('/sessions/' + id + '/messages')) await ready
        return original(input, init)
      }
    }, child.childId)
    await page.goto(push.notification.navigate)
    await expect(panel.getByText('Load earlier replies', { exact: true })).toBeEnabled()
    await page.evaluate(() => window.dispatchEvent(new Event('resume-agent')))
    await page.unroute(discussionPath)
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1)
    await expect(panel.locator('[data-thread-target]')).toHaveAttribute('data-message-id', target.messageUuid)
    expect(older).toEqual([])
    await expect(page).toHaveURL(new RegExp('/sessions/' + sessionId + '$'))
    await expect(input).toHaveText('')
    await input.fill('What should we measure next?')
    await input.press('Enter')
    await expect(second.getByTestId('thread-agent-reply')).toHaveCount(2, { timeout: 15000 })
    const next = (await (await page.request.get(root + '/' + linked.childId + '/messages')).json()).messages
    expect(next).toHaveLength(4)
    const updated = await liveTurns()
    expect(updated).toHaveLength(6)
    expect(updated.at(-2)?.text).toBe('What should we measure next?')
    expect(updated.at(-1)?.uuid).toBe(next[3].id)
    const context = await page.request.get(
      '/api/x-agent/sessions/' + linked.childId + '/side-chat-references/' + next[2].id,
      {
        headers: { Authorization: 'Bearer ' + proxyTokenFor(agent.slug) },
      },
    )
    expect((await context.json()).turns.map((t: { text: string }) => t.text).slice(-2)).toEqual([
      '@Graham Thanks!',
      'What should we measure next?',
    ])
    expect(errors).toEqual([])
    // Both tabs are still connected when the owner demotes and removes a member.
    const access = endpoint + '/access/' + graham.id
    expect((await page.request.patch(access, { data: { role: 'viewer' } })).ok()).toBeTruthy()
    await expect(second.getByTestId('thread-reply-input')).toHaveCount(0, { timeout: 10000 })
    await expect(second.getByTestId('thread-agent-reply')).toHaveCount(2)
    expect((await page.request.delete(access)).ok()).toBeTruthy()
    await expect(second).toHaveCount(0, { timeout: 10000 })
    await expect(other.getByText('Include a baseline.')).toHaveCount(0)
    await other.goto('/agents/' + agent.slug + '/sessions/' + sessionId)
    await expect(other.getByTestId('thread-summary')).toHaveCount(0)
    await expect(other.getByText('Include a baseline.')).toHaveCount(0)
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('independent identities, concurrent starts, receipts and revoked access', async ({ page, browser, baseURL }) => {
  test.setTimeout(150_000)
  const contexts: BrowserContext[] = []
  try {
    const {
      agent,
      people: [west, graham, reader, outside],
      sessionId,
      endpoint,
    } = await setupTeam(browser, page, baseURL, contexts, ['Owner', 'Member', 'Reader', 'Outside'])
    const a = west.context.request,
      b = graham.context.request,
      c = reader.context.request,
      d = outside.context.request
    expect((await a.post(endpoint + '/access', { data: { userId: reader.id, role: 'viewer' } })).status()).toBe(201)
    const path = endpoint + '/sessions/' + sessionId,
      root = path + '/side-chats'
    const answer = async () =>
      ((await (await a.get(path + '/messages')).json()) as { id: string; type: string }[]).find(
        (m) => m.type === 'assistant',
      )?.id
    await expect.poll(answer).toBeTruthy()
    const anchorMessageUuid = await answer()
    const start = async (actor: APIRequestContext, discussion: string, message: string) => {
      const res = await actor.post(path + '/threads/' + discussion + '/replies', {
        data: { anchorMessageUuid, requestId: discussion, text: '@' + agent.name + ' ' + message, invokeAgent: true },
      })
      expect(res.ok(), String(res.status())).toBeTruthy()
      const linked = async () =>
        (
          (await (await actor.get(path + '/threads')).json()).threads as {
            discussionId: string
            childId?: string
          }[]
        ).find((item) => item.discussionId === discussion)?.childId
      await expect.poll(linked).toBeTruthy()
      return { id: (await linked())!, replayed: res.status() === 200, discussion }
    }
    const ids = new Set<string>()
    const iterations = Number(process.env.SIDE_CHAT_RACES ?? 1)
    // Simulate a lost response after the server accepted the operation.
    const tab = await graham.context.newPage()
    await tab.goto('/api/user-settings')
    await tab.route('**/threads/*/replies', async (route) => {
      const res = await route.fetch()
      expect(res.ok()).toBeTruthy()
      await route.abort('connectionreset')
    })
    for (let i = 0; i < iterations; i++) {
      const key = randomUUID()
      const first = () => start(a, key, 'Owner ' + i)
      const otherKey = randomUUID()
      const second = () => start(b, otherKey, 'Member ' + i)
      const loss = tab.evaluate(
        async ({ root, body }) => {
          try {
            await fetch(root, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
            return false
          } catch {
            return true
          }
        },
        {
          root: path + '/threads/' + otherKey + '/replies',
          body: { anchorMessageUuid, requestId: otherKey, text: '@' + agent.name + ' Member ' + i, invokeAgent: true },
        },
      )
      const [x, y, z] = await Promise.all(i % 2 ? [second(), first(), first()] : [first(), second(), first()])
      const [owner, member] = i % 2 ? [y, x] : [x, y]
      expect(owner.id).toEqual(z.id)
      expect(owner.replayed).not.toEqual(z.replayed)
      // A request ID cannot be stolen by a different account.
      const stolen = await b.post(path + '/threads/' + key + '/replies', {
        data: { anchorMessageUuid, requestId: key, text: '@' + agent.name + ' Owner ' + i, invokeAgent: true },
      })
      expect(stolen.status()).toBe(409)
      expect(owner.id).not.toEqual(member.id)
      ids.add(owner.id)
      ids.add(member.id)
      // Replay without the assigned session ID after losing the response.
      expect(await loss).toBe(true)
      const retry = await second()
      expect(retry.id).toBe(member.id)
      expect(retry.replayed).toBe(true)
      for (const [child, person] of [
        [owner, west],
        [member, graham],
      ] as const) {
        const transcript = async () => (await (await c.get(endpoint + '/sessions/' + child.id + '/messages')).json()).messages
        await expect.poll(async () => (await transcript()).length).toBe(2)
        const messages = await transcript()
        expect(messages[0]).toMatchObject({
          id: expect.any(String),
          sender: { id: person.id },
          content: { text: expect.stringContaining(person.name + ' ' + i) },
        })
        expect(JSON.stringify(messages)).not.toContain('Draft the launch plan')
      }
    }
    expect(ids.size).toBe(iterations * 2)
    const indexed = await joinedThreads(c, path)
    expect(new Set(indexed.map(row => row.childId))).toEqual(ids)
    const id = indexed[0].childId
    const child = endpoint + '/sessions/' + id
    const row = async (actor: APIRequestContext) => (await joinedThreads(actor, path)).find(r => r.childId === id)!
    await expect.poll(async () => (await row(a)).replyCount).toBe(2)
    const cutoff = (await row(a)).lastAgentMessageUuid
    expect((await a.post(path + '/threads/' + indexed[0].discussionId + '/read', { data: { throughAgentMessageUuid: cutoff } })).ok()).toBeTruthy()
    expect((await row(a)).agentUnreadCount).toBe(0)
    expect((await row(b)).agentUnreadCount).toBeGreaterThan(0)
    expect((await row(c)).agentUnreadCount).toBeGreaterThan(0)
    expect((await b.post(child + '/typing', { data: {} })).status()).toBe(404)
    for (const suffix of ['/raw-log', '/usage', '/side-chats', '/threads']) {
      expect((await b.get(endpoint + '/sessions/' + id + suffix, { timeout: 5000 })).status()).toBe(404)
    }
    for (const suffix of ['', '/messages', '/typing', '/interrupt', '/answer-question', '/upload-file']) {
      expect([403, 404]).toContain(
        (await c.post(suffix ? child + suffix : root, { data: { content: 'Denied' } })).status(),
      )
    }
    expect([403, 404]).toContain((await c.patch(root + '/' + id, { data: { name: 'Denied' } })).status())
    expect([403, 404]).toContain((await c.delete(child)).status())
    for (const url of [root, child, child + '/messages', child + '/stream']) {
      expect([403, 404]).toContain((await d.get(url, { timeout: 5000 })).status())
    }
    const discussion = path + '/threads/' + indexed[0].discussionId
    const reply = async (actor: APIRequestContext, content: string) => {
      const result = await actor.post(discussion + '/replies', {
        data: {
          anchorMessageUuid,
          requestId: randomUUID(),
          text: '@' + agent.name + ' ' + content,
          invokeAgent: true,
        },
      })
      expect(result.status()).toBe(201)
    }
    await Promise.all([reply(a, 'Additional owner turn'), reply(b, 'Additional teammate turn')])
    const latest = async () =>
      (await (await a.get(child + '/messages')).json()).messages as {
        sender?: { id: string }
        content: { text: string }
      }[]
    await expect.poll(async () => (await latest()).filter((m) => m.sender).length).toBe(3)
    const sent = await latest()
    expect(sent.find((m) => m.content.text?.includes('Additional owner turn'))?.sender?.id).toBe(west.id)
    expect(sent.find((m) => m.content.text?.includes('Additional teammate turn'))?.sender?.id).toBe(graham.id)
    await expect.poll(async () => (await row(a)).lastAgentMessageUuid).not.toBe(cutoff)
    expect((await a.post(path + '/threads/' + indexed[0].discussionId + '/read', { data: { throughAgentMessageUuid: cutoff } })).status()).toBe(409)
    const share = async (discussionId: string) =>
      a.post(path + '/messages', {
        data: { content: 'Review this discussion', sideChatReference: { version: 2, discussionId } },
      })
    expect((await share(randomUUID())).status()).toBe(409)
    expect((await share(indexed[0].discussionId)).status()).toBe(201)
    await expect.poll(async () => (await c.get(path + '/messages')).text()).toContain(indexed[0].discussionId)
    const messages: { id: string; content: { text?: string } }[] = await (await c.get(path + '/messages')).json()
    const card = messages.find((m) => m.content.text?.includes('[Shared thread v2]'))
    expect(card?.content.text).toContain(indexed[0].discussionId)
    expect(card?.content.text).not.toContain('Additional teammate turn')
    const token = proxyTokenFor(agent.slug)
    const readThread = () =>
      a.get('/api/x-agent/sessions/' + sessionId + '/side-chat-references/' + card?.id, {
        headers: { Authorization: 'Bearer ' + token },
      })
    const readerPage = await readThread()
    expect(readerPage.status()).toBe(200)
    const pageData = (await readerPage.json()) as { turns: { type: string; text: string; sender?: string }[] }
    const people = pageData.turns.filter((turn) => turn.type === 'user')
    expect(people).toHaveLength(3)
    expect(people.find((turn) => turn.text.includes('Additional owner turn'))?.sender).toEqual(west.name)
    expect(people.find((turn) => turn.text.includes('Additional teammate turn'))?.sender).toEqual(graham.name)
    expect(pageData.turns.some((turn) => turn.type === 'assistant')).toBe(true)
    expect(JSON.stringify(pageData)).not.toContain('Draft the launch plan')
    const silentReply = (text: string) =>
      a.post(discussion + '/replies', {
        data: {
          anchorMessageUuid,
          requestId: randomUUID(),
          text: appendMentions('@Reader ' + text, [{ kind: 'user', id: reader.id, name: reader.name }], {
            silent: true,
          }),
        },
      })
    expect((await silentReply('Decision after sharing')).status()).toBe(201)
    const refreshed = await readThread()
    expect(refreshed.status()).toBe(200)
    expect((await refreshed.json()).turns).toContainEqual(
      expect.objectContaining({ text: '@Reader Decision after sharing', sender: west.name }),
    )
    expect((await a.patch(endpoint + '/access/' + graham.id, { data: { role: 'viewer' } })).ok()).toBeTruthy()
    expect([403, 404]).toContain((await b.post(child + '/messages', { data: { content: 'Denied' } })).status())
    expect((await b.get(child + '/messages')).ok()).toBeTruthy()
    expect((await a.delete(endpoint + '/access/' + graham.id)).ok()).toBeTruthy()
    for (const suffix of ['', '/messages', '/stream']) {
      expect([403, 404]).toContain((await b.get(child + suffix, { timeout: 5000 })).status())
    }
    // Force an older page without spending any agent turns. Every server
    // message must appear once, and no page can expose the inherited prompt.
    if (iterations > 1) {
      for (let i = 0; i < 51; i++) expect((await silentReply('Page sample ' + i)).status()).toBe(201)
      const seen = new Set<string>()
      let cursor: string | null = null
      do {
        const url = discussion + (cursor ? '?before=' + cursor : '')
        const response = (await (await c.get(url)).json()) as {
          replies: { id: string; text: string }[]
          before: string | null
        }
        expect(response.replies.length).toBeLessThanOrEqual(50)
        expect(JSON.stringify(response.replies)).not.toContain('Draft the launch plan')
        for (const message of response.replies) {
          expect(seen.has(message.id)).toBe(false)
          seen.add(message.id)
        }
        cursor = response.before
      } while (cursor)
      expect(seen.size).toBe(55)
      expect((await latest()).filter((m) => m.sender)).toHaveLength(3)
    }
    expect((await a.delete(path)).ok()).toBeTruthy()
    expect((await c.get(child + '/messages')).status()).toBe(404)
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('side chat tools, queue cancellation and stop stay in the drawer while main works', async ({
  browser,
  page,
  baseURL,
}) => {
  test.setTimeout(90000)
  const contexts: BrowserContext[] = []
  try {
    const { agent, sessionId, endpoint } = await setupTeam(browser, page, baseURL, contexts, ['Owner', 'Member'])
    await openSession(page, agent.slug, sessionId)
    await expect(page.getByTestId('message-assistant').first()).toBeVisible()
    const main = page.getByTestId('message-input').first()
    await page.getByTestId('message-assistant').first().getByTestId('reply-in-thread').click()
    const panel = page.getByTestId('side-panel')
    const input = panel.getByTestId('thread-reply-input')
    const send = async (text: string) => {
      await input.fill('@' + agent.name + ' ' + text)
      await input.press('Enter')
    }
    await send('ask question')
    const slot = panel.getByTestId('pending-request-slot')
    await expect(slot).toContainText('Which database should we use?', { timeout: 10000 })
    await main.fill('Please work very slowly on the main report')
    await main.press('Enter')
    await expect(page.getByTestId('stop-button').first()).toBeVisible()
    await main.fill('Unsent main draft')
    await slot.locator('label').filter({ hasText: 'SQLite' }).click()
    const answered = page.waitForResponse((r) => r.url().endsWith('/answer-question'))
    await slot.getByTestId('question-submit-btn').click()
    const result = await answered
    const root = new URL(result.url()).pathname.replace(/\/answer-question$/, '')
    const childId = root.split('/').at(-1)
    expect(root).toBe(endpoint + '/sessions/' + childId)
    expect(childId).not.toBe(sessionId)
    expect(result.ok()).toBeTruthy()
    await expect(slot).toHaveCount(0)
    await expect(panel.getByTestId('stop-button')).toHaveCount(0)
    await send('Please work very slowly on the side report')
    await expect(panel.getByTestId('stop-button')).toBeVisible()

    // Exercise the same reviewed lookup a running agent sends, including
    // its caller session. Only the thread should ask for the decision.
    const token = proxyTokenFor(agent.slug)
    const lookup = page.request.post('/api/x-agent/list', {
      headers: { Authorization: 'Bearer ' + token },
      data: { _callerSessionId: childId },
    })
    const card = panel.getByTestId('xagent-review-request')
    await expect(card).toBeVisible()
    await expect(page.getByTestId('xagent-review-request')).toHaveCount(1)
    await card.getByTestId('xagent-review-deny-btn').click()
    expect((await lookup).status()).toBe(403)
    await expect(slot).toHaveCount(0)
    await expect(main).toContainText('Unsent main draft')
    await input.fill('Cancel this message before pickup after turn')
    await input.press('Enter')
    await expect(panel.getByTestId('cancel-queued-message')).toBeVisible()
    // Drop the renderer cache. The owner's queue controls must come back
    // from the saved discussion, including when the child was already busy.
    await page.reload()
    await page.getByTestId('thread-summary').first().click()
    await main.fill('Unsent main draft')
    const cancelled = page.waitForResponse(
      (r) => r.request().method() === 'DELETE' && r.url().includes('/queued-messages/'),
    )
    await panel.getByTestId('cancel-queued-message').click()
    const cancel = await cancelled
    expect(cancel.url()).toContain(root)
    expect(await cancel.json()).toMatchObject({ cancelled: true })
    const stopped = page.waitForResponse((r) => r.url().endsWith('/interrupt'))
    await panel.getByTestId('stop-button').click()
    const stop = await stopped
    expect(stop.url()).toContain(root)
    expect(stop.ok()).toBeTruthy()
    await expect(main).toContainText('Unsent main draft')
    await expect(page.getByTestId('message-assistant').filter({ hasText: 'Finished the slow work.' })).toHaveCount(1, {
      timeout: 20000,
    })
    await expect(panel).not.toContainText('Finished the slow work.')
    await page.reload()
    await page.getByTestId('thread-summary').first().click()
    await expect(panel.getByTestId('thread-cancelled')).toHaveText('Agent request canceled')
    await expect(panel.getByTestId('thread-reply').last()).toContainText('Cancel this message before pickup after turn')
    await expect(panel.getByTestId('cancel-queued-message')).toHaveCount(0)
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('a teammate can interrupt a shared run and loses the open thread on revocation mid-run', async ({
  browser,
  page,
  baseURL,
}) => {
  test.setTimeout(90000)
  const contexts: BrowserContext[] = []
  try {
    const {
      agent,
      sessionId,
      endpoint,
      people: [, member, outsider],
    } = await setupTeam(browser, page, baseURL, contexts, ['Owner', 'Member', 'Outside'])
    const other = await member.context.newPage()
    await Promise.all([page, other].map((tab) => openSession(tab, agent.slug, sessionId)))
    await page.getByTestId('message-assistant').first().getByTestId('reply-in-thread').click()
    const panel = page.getByTestId('side-panel')
    const peer = other.getByTestId('side-panel')
    const input = panel.getByTestId('thread-reply-input')
    const send = async (content: string) => {
      await input.fill('@' + agent.name + ' ' + content)
      await input.press('Enter')
      await expect(panel.getByTestId('stop-button')).toBeVisible()
    }
    await send('Please work very slowly on the side report')
    await other.getByTestId('thread-summary').click()
    const stopped = other.waitForResponse((r) => r.url().endsWith('/interrupt'))
    await peer.getByTestId('stop-button').click()
    const response = await stopped
    expect(response.ok()).toBeTruthy()
    const childId = new URL(response.url()).pathname.split('/').at(-2)
    expect(childId).not.toBe(sessionId)
    expect(response.url()).toContain(endpoint + '/sessions/' + childId + '/interrupt')
    await expect(panel.getByTestId('stop-button')).toHaveCount(0)
    await expect(peer.getByTestId('stop-button')).toHaveCount(0)

    await send('Please work very slowly on a private update')
    await expect(peer.getByTestId('stop-button')).toBeVisible()
    expect((await page.request.delete(endpoint + '/access/' + member.id)).ok()).toBeTruthy()
    await expect(peer).toHaveCount(0, { timeout: 10000 })
    const transcript = endpoint + '/sessions/' + childId + '/messages'
    expect([403, 404]).toContain((await other.request.get(transcript)).status())
    await expect(panel).toContainText('Finished the slow work.', { timeout: 20000 })
    await expect(other.getByText('Finished the slow work.')).toHaveCount(0)

    // Switch accounts without a signed-out interval where the open app
    // can redirect to login before the new session is established.
    const switched = await page.request.post('/api/auth/sign-in/email', {
      headers: { Origin: new URL(page.url()).origin },
      data: { email: outsider.email, password: 'CollaborationTesting123!' },
    })
    expect(switched.ok()).toBeTruthy()
    expect((await switched.json()).user.id).toBe(outsider.id)
    await page.reload()
    await expect
      .poll(async () => (await (await page.request.get('/api/auth/get-session')).json())?.user?.id)
      .toBe(outsider.id)
    expect([403, 404]).toContain((await page.request.get(transcript)).status())
    await expect(panel).toHaveCount(0)
    await expect(page.getByText(/private update/)).toHaveCount(0)
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
})

test('one Reply action, selectable agent mentions, separate siblings and a stable model hint', async ({
  browser,
  page,
  baseURL,
}) => {
  test.setTimeout(75000)
  const contexts: BrowserContext[] = []
  try {
    const { agent, sessionId, endpoint } = await setupTeam(browser, page, baseURL, contexts, ['Owner', 'Member'])
    await openSession(page, agent.slug, sessionId)
    const answer = page.getByTestId('message-assistant').first()
    await answer.hover()
    await answer.getByRole('button', { name: 'Reply', exact: true }).click()
    const panel = page.getByTestId('side-panel')
    const input = panel.getByTestId('thread-reply-input')
    // Remove the suggested recipient using the editor's actual chip handling.
    await input.press('Backspace')
    await input.press('Backspace')
    await expect(input.locator('[data-chip]')).toHaveCount(0)
    await input.fill(['sk-', 'SyntheticOnly0123456789ABCDEfGHIjklmnop'].join(''))
    await expect(panel.getByRole('button', { name: 'Send securely to the agent' })).toBeVisible()
    await panel.getByRole('button', { name: 'Dismiss key suggestion' }).click()
    await input.fill('')
    await input.pressSequentially('First discussion')
    await input.press('Enter')
    await expect(panel.getByTestId('thread-reply')).toHaveCount(1)
    await panel.getByRole('button', { name: 'New thread', exact: true }).click()
    await expect(panel.getByTestId('thread-reply')).toHaveCount(0)
    await expect(input.locator('[data-chip]')).toContainText(agent.name)
    await input.fill('')
    await input.pressSequentially('@Scout')
    const menu = page.getByTestId('mention-menu')
    await expect(menu).toContainText(agent.name)
    await menu.getByRole('option').filter({ hasText: agent.name }).click()
    await page.keyboard.type('Second discussion')
    await page.keyboard.press('Enter')
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1, { timeout: 15000 })
    await expect(panel.getByTestId('thread-reply')).toHaveCount(1)
    await expect(panel).not.toContainText('First discussion')
    await expect(input).toHaveText('')
    await input.pressSequentially('A follow-up')
    await input.press('Enter')
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(2, { timeout: 15000 })
    await expect(panel.getByTestId('thread-reply').last()).toContainText('A follow-up')
    await expect(panel.getByTestId('thread-reply').last()).not.toContainText(agent.name)
    await input.fill('Draft for the team')
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    await panel.getByTestId('thread-row').filter({ hasNotText: 'First discussion' }).click()
    await expect(input).toHaveText('Draft for the team')
    await expect(input.locator('[data-chip]')).toHaveCount(0)
    await expect(answer.getByTestId('thread-summary')).toContainText('2 threads')
    await panel.getByRole('button', { name: 'Thread model' }).focus()
    await expect(page.getByText('Inherited from main when this thread started.').first()).toBeVisible()
    await page.keyboard.press('Escape')
    await panel.getByRole('button', { name: 'Back to threads' }).click()
    await expect(panel.getByTestId('thread-row')).toHaveCount(2)
    await panel.getByTestId('thread-row').filter({ hasText: 'First discussion' }).click()
    await expect(panel.getByTestId('thread-reply')).toHaveText(/First discussion/)
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(0)
    await expect(panel).not.toContainText('Second discussion')
    await expect(input.locator('[data-chip]')).toHaveCount(0)
    const path = endpoint + '/sessions/' + sessionId
    expect(await joinedThreads(page.request, path)).toHaveLength(1)
    expect((await (await page.request.get(path + '/threads')).json()).threads).toHaveLength(2)
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('retrying a file-only invitation after a lost response keeps one request across drawer and tab changes', async ({
  browser, page, baseURL,
}) => {
  test.setTimeout(90_000)
  const contexts: BrowserContext[] = []
  try {
    const { agent, sessionId } = await setupTeam(browser, page, baseURL, contexts, ['Owner', 'Member'])
    await openSession(page, agent.slug, sessionId)
    const answer = page.getByTestId('message-assistant').first()
    await answer.hover()
    await answer.getByRole('button', { name: 'Reply', exact: true }).click()
    const panel = page.getByTestId('side-panel')
    const input = panel.getByTestId('thread-reply-input')
    const attach = async () => {
      await panel.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
        name: 'proposal.txt', mimeType: 'text/plain', buffer: Buffer.from('Proposal'),
      })
      await expect(panel.getByTestId('attachment-preview')).toHaveAttribute('data-attachment-status', 'done')
    }
    await attach()
    await panel.getByRole('button', { name: 'Close thread panel' }).click()
    await answer.getByTestId('reply-in-thread').click()
    await expect(panel.getByTestId('attachment-preview')).toHaveAttribute('data-attachment-status', 'done')
    await expect(input.locator('[data-chip]')).toContainText(agent.name)

    const statuses: number[] = []
    await page.route('**/threads/*/replies', async route => {
      const response = await route.fetch()
      statuses.push(response.status())
      await route.abort()
    }, { times: 2 })
    const loseResponse = async () => {
      const failed = page.waitForEvent('requestfailed', req => req.url().endsWith('/replies'))
      await input.press('Enter')
      return (await failed).postDataJSON()
    }
    const original = await loseResponse()
    expect(original.invokeAgent).toBe(true)
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1, { timeout: 15000 })
    await panel.getByRole('button', { name: 'Close thread panel' }).click()
    await answer.getByTestId('thread-summary').click()
    expect(await loseResponse()).toEqual({ ...original, recoverRequest: true })
    expect(statuses).toEqual([201, 200])

    await page.reload()
    await answer.getByTestId('thread-summary').click()
    await attach()
    const retry = page.waitForResponse(res => res.url().endsWith('/replies') && res.request().method() === 'POST')
    await input.press('Enter')
    const response = await retry
    expect(response.status()).toBe(200)
    expect(response.request().postDataJSON()).toMatchObject({ requestId: original.requestId, recoverRequest: true })
    await expect(panel.getByTestId('thread-reply')).toHaveCount(1)
    await expect(panel.getByTestId('thread-agent-reply')).toHaveCount(1)
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
})

test('keeps the reading position when a teammate replies during a slow history load', async ({ browser, page, baseURL }) => {
  test.setTimeout(90_000)
  const contexts: BrowserContext[] = []
  try {
    const { people, agent, endpoint, sessionId } = await setupTeam(browser, page, baseURL, contexts, ['Alex', 'Maya'])
    const parent = endpoint + '/sessions/' + sessionId
    const source = async () => {
      const messages = await (await page.request.get(parent + '/messages')).json() as { type: string; id: string }[]
      return messages.find(row => row.type === 'user')?.id
    }
    await expect.poll(source).toBeTruthy()
    const anchorMessageUuid = await source()
    const discussionId = randomUUID()
    const path = parent + '/threads/' + discussionId
    const send = async (index: number, sequence: number) => {
      const response = await people[index].context.request.post(path + '/replies', {
        data: { requestId: sequence ? randomUUID() : discussionId, anchorMessageUuid, text: 'Update ' + sequence },
      })
      expect(response.ok()).toBeTruthy()
    }
    for (let i = 0; i < 55; i++) await send(0, i)
    await openSession(page, agent.slug, sessionId)
    await page.getByTestId('thread-summary').click()
    const tray = page.getByTestId('thread-tray')
    const earlier = tray.getByRole('button', { name: 'Load earlier replies' })
    await earlier.scrollIntoViewIfNeeded()
    const row = tray.getByText('Update 7', { exact: true })
    await expect(row).toBeInViewport()
    const top = () => row.evaluate(el => el.getBoundingClientRect().top)
    const before = await top()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**' + path + '?before=*', async route => {
      await gate
      await route.continue()
    }, { times: 1 })
    const fetching = page.waitForRequest(request => request.url().includes(path + '?before='))
    await earlier.click()
    await fetching
    try {
      await send(1, 55)
    } finally {
      release()
    }
    await expect(tray.getByText('Update 55', { exact: true })).toHaveCount(1)
    await expect(tray.getByText('Update 0', { exact: true })).toHaveCount(1)
    await expect(tray.getByTestId('thread-reply')).toHaveCount(56)
    await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2)
  } finally {
    for (const context of contexts) await context.close()
  }
})
