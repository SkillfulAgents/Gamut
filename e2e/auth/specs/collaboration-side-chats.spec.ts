import { mockRecorder } from '../../helpers/mock-recorder'
import { timestampedUploadNamePattern } from '../../helpers/upload-filename'
import { randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { AppPage } from '../../pages/app.page'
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

  const created = await page.request.post('/api/agents', { data: { name: `Scout ${stamp}` } })
  expect(created.ok()).toBeTruthy()
  const agent = (await created.json()) as { slug: string }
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
    } = await setupTeam(browser, page, baseURL, contexts, ['West', 'Graham'])
    await openSession(page, agent.slug, sessionId)
    await expect(page.getByTestId('message-assistant').first()).toBeVisible({ timeout: 30_000 })
    const other = await graham.context.newPage()
    await openSession(other, agent.slug, sessionId)
    const path = endpoint + '/sessions/' + sessionId
    const root = path + '/side-chats'
    const errors: string[] = []
    for (const tab of [page, other]) {
      tab.on('pageerror', (e) => errors.push(e.message))
      tab.on('response', (r) => {
        if (r.status() >= 400 && r.url().includes('/sessions/')) errors.push(r.status() + ' ' + r.url())
      })
    }
    const start = page.getByTestId('start-side-chat').first()
    await start.hover()
    await start.click()
    const panel = page.getByTestId('side-panel')
    const input = panel.getByTestId('message-input')
    await expect(input).toBeVisible()
    expect((await (await page.request.get(root)).json()).chats).toEqual([])
    // Hold the summary in its pre-title state even if the mock generates
    // a name immediately. The heading must not flash a generic "New thread".
    await page.route('**/sessions/' + sessionId + '/side-chats?*', async route => {
      const response = await route.fetch()
      const json = await response.json()
      for (const chat of json.chats) chat.name = null
      await route.fulfill({ response, json })
    })
    const heading = panel.getByRole('heading', { name: /^New thread with Scout / })
    await expect(heading).toBeVisible()
    await input.fill('How should we measure activation?')
    await input.press('Enter')
    await expect(panel.getByTestId('message-user')).toContainText('measure activation', { timeout: 10000 })
    await expect(panel.getByTestId('message-assistant')).toHaveCount(1)
    await expect(heading).toBeVisible()
    await page.unroute('**/sessions/' + sessionId + '/side-chats?*')
    await expect(panel.getByTestId('start-side-chat')).toHaveCount(0)
    await expect(panel).not.toContainText('Draft the launch plan')
    await expect(panel).not.toContainText('New request:')
    await expect(other.getByTestId('side-chat-count')).toHaveCount(1)
    await expect(other.getByTestId('side-chat-count')).toHaveText(/1 thread with Scout \d+/)
    await other.getByTestId('side-chat-count').click()
    const second = other.getByTestId('side-panel')
    await expect(second.getByTestId('message-user')).toContainText(west.name.split(' ')[0])
    await expect(second.getByRole('button', { name: /Model and effort/ })).toBeVisible()
    const uploaded = other.waitForResponse((r) => r.url().includes('/upload-file') && r.request().method() === 'POST')
    await second.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
      name: 'baseline.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Pilot baseline'),
    })
    const upload = await uploaded
    expect(upload.url()).toContain(root + '/')
    expect(upload.ok()).toBeTruthy()
    await second.getByTestId('message-input').fill('Include a baseline.')
    await expect(panel.getByTestId('typing-names')).toContainText(graham.name)
    await expect(page.getByTestId('typing-indicator')).toHaveCount(1)
    await second.getByTestId('message-input').press('Enter')
    await expect(panel.getByTestId('message-assistant')).toHaveCount(2, { timeout: 15000 })
    await expect(panel.getByTestId('message-user').last()).toContainText('Include a baseline.')
    await expect(panel.getByTestId('message-user').last()).toContainText(timestampedUploadNamePattern('baseline.txt'))
    await expect(panel.getByTestId('message-user').last()).toContainText(graham.name.split(' ')[0])
    await expect(panel.getByTestId('message-input')).toBeVisible()
    // The recipient must be able to open an upload from the other account.
    const attachment = panel.getByTestId('file-pill')
    await expect(attachment).toHaveRole('button')
    await attachment.click()
    const preview = page.getByTestId('file-tab')
    await expect(preview).toContainText(timestampedUploadNamePattern('baseline.txt'))
    await preview.getByTestId('file-tab-close').click()
    await expect(panel.getByTestId('message-assistant')).toHaveCount(2)
    await page.getByRole('button', { name: 'Full screen', exact: true }).click()
    await expect(page).toHaveURL(new RegExp('/sessions/' + sessionId + '$'))
    await expect(panel.getByTestId('message-assistant')).toHaveCount(2)
    await page.getByRole('button', { name: 'Exit full screen' }).click()
    await panel.getByText('Reply in main').click()
    await expect(panel).toHaveCount(0)
    await expect(page.getByTestId('message-user')).toHaveCount(1)
    await expect(page.locator('[data-thread-reference]')).toHaveCount(1)
    // Following a notification must open the drawer once, even while the
    // router is still removing the consumed target from the URL.
    const child = (await (await page.request.get(root)).json()).chats[0]
    await page.goto('/agents/' + agent.slug + '/sessions/' + sessionId + '?sideChatId=' + child.id)
    await expect(panel.getByTestId('message-assistant')).toHaveCount(2)
    await expect(page).toHaveURL(new RegExp('/sessions/' + sessionId + '$'))
    expect(errors).toEqual([])
    // Both tabs are still connected when the owner demotes and removes a member.
    const access = endpoint + '/access/' + graham.id
    expect((await page.request.patch(access, { data: { role: 'viewer' } })).ok()).toBeTruthy()
    await expect(second.getByTestId('message-input')).toHaveCount(0, { timeout: 10000 })
    await expect(second.getByTestId('message-assistant')).toHaveCount(2)
    expect((await page.request.delete(access)).ok()).toBeTruthy()
    await expect(second).toHaveCount(0, { timeout: 10000 })
    await expect(other.getByText('Include a baseline.')).toHaveCount(0)
    await other.goto('/agents/' + agent.slug + '/sessions/' + sessionId)
    await expect(other.getByTestId('side-chat-count')).toHaveCount(0)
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
    const start = async (actor: APIRequestContext, requestId: string, message: string) => {
      const res = await actor.post(root, { data: { anchorMessageUuid, requestId, message } })
      expect(res.ok(), String(res.status())).toBeTruthy()
      return (await res.json()) as { id: string; replayed: boolean; initialMessageUuid: string }
    }
    const rows = async (actor: APIRequestContext, suffix = '') =>
      (await (await actor.get(root + suffix)).json()).chats as {
        id: string
        unreadCount: number
        lastMessageUuid: string
        replyCount: number
      }[]
    const ids = new Set<string>()
    const iterations = Number(process.env.SIDE_CHAT_RACES ?? 1)
    // Simulate a lost response after the server accepted the operation.
    const tab = await graham.context.newPage()
    await tab.goto('/api/user-settings')
    await tab.route('**/side-chats', async (route) => {
      const res = await route.fetch()
      expect(res.ok()).toBeTruthy()
      await route.abort('connectionreset')
    })
    for (let i = 0; i < iterations; i++) {
      const key = randomUUID()
      const first = () => start(a, key, 'Owner ' + i)
      const second = () => start(b, key, 'Member ' + i)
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
        { root, body: { anchorMessageUuid, requestId: key, message: 'Member ' + i } },
      )
      const [x, y, z] = await Promise.all(i % 2 ? [second(), first(), first()] : [first(), second(), first()])
      const [owner, member] = i % 2 ? [y, x] : [x, y]
      expect(owner.id).toEqual(z.id)
      expect(owner.replayed).not.toEqual(z.replayed)
      expect(owner.initialMessageUuid).toEqual(z.initialMessageUuid)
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
        const transcript = async () => (await (await c.get(root + '/' + child.id + '/transcript')).json()).messages
        await expect.poll(async () => (await transcript()).length).toBe(2)
        const messages = await transcript()
        expect(messages[0]).toMatchObject({
          id: child.initialMessageUuid,
          sender: { id: person.id },
          content: { text: expect.stringContaining(person.name + ' ' + i) },
        })
        expect(JSON.stringify(messages)).not.toContain('Draft the launch plan')
      }
    }
    expect(ids.size).toBe(iterations * 2)
    const indexed = await rows(c, '?limit=100')
    expect(indexed.length).toBe(Math.min(100, ids.size))
    if (ids.size > 100) {
      const rest = await rows(c, '?limit=100&cursor=' + indexed.at(-1)!.id)
      expect(new Set([...indexed, ...rest].map((row) => row.id))).toEqual(ids)
    }
    const id = indexed[0].id,
      child = root + '/' + id
    const row = async (actor: APIRequestContext) => (await rows(actor, '?limit=100')).find((r) => r.id === id)!
    await expect.poll(async () => (await row(a)).replyCount).toBe(2)
    const cutoff = (await row(a)).lastMessageUuid
    expect((await a.post(child + '/read', { data: { throughMessageUuid: cutoff } })).ok()).toBeTruthy()
    expect((await row(a)).unreadCount).toBe(0)
    expect((await row(b)).unreadCount).toBeGreaterThan(0)
    expect((await row(c)).unreadCount).toBeGreaterThan(0)
    expect((await b.post(child + '/typing', { data: {} })).ok()).toBeTruthy()
    for (const suffix of ['/messages', '/raw-log', '/stream', '/side-chats', '/threads']) {
      expect((await b.get(endpoint + '/sessions/' + id + suffix, { timeout: 5000 })).status()).toBe(404)
    }
    for (const suffix of ['', '/messages', '/typing', '/interrupt', '/answer-question', '/upload-file']) {
      expect([403, 404]).toContain(
        (await c.post(suffix ? child + suffix : root, { data: { content: 'Denied' } })).status(),
      )
    }
    expect([403, 404]).toContain((await c.patch(child, { data: { name: 'Denied' } })).status())
    expect([403, 404]).toContain((await c.delete(child)).status())
    for (const url of [root, child, child + '/transcript', child + '/messages', child + '/stream']) {
      expect([403, 404]).toContain((await d.get(url, { timeout: 5000 })).status())
    }
    const reply = async (actor: APIRequestContext, content: string) => {
      const result = await actor.post(child + '/messages', { data: { content } })
      expect(result.status()).toBe(201)
    }
    await Promise.all([reply(a, 'Additional owner turn'), reply(b, 'Additional teammate turn')])
    const latest = async () =>
      (await (await a.get(child + '/transcript')).json()).messages as {
        sender?: { id: string }
        content: { text: string }
      }[]
    await expect.poll(async () => (await latest()).filter((m) => m.sender).length).toBe(3)
    const sent = await latest()
    expect(sent.find((m) => m.content.text?.includes('Additional owner turn'))?.sender?.id).toBe(west.id)
    expect(sent.find((m) => m.content.text?.includes('Additional teammate turn'))?.sender?.id).toBe(graham.id)
    await expect.poll(async () => (await row(a)).lastMessageUuid).not.toBe(cutoff)
    expect((await a.post(child + '/read', { data: { throughMessageUuid: cutoff } })).status()).toBe(409)
    const share = async (throughMessageUuid: string) =>
      a.post(path + '/messages', {
        data: {
          content: 'Only through the original reply',
          sideChatReference: { version: 1, childId: id, throughMessageUuid },
        },
      })
    expect((await share(anchorMessageUuid!)).status()).toBe(409)
    expect((await share(cutoff)).status()).toBe(201)
    await expect.poll(async () => (await c.get(path + '/messages')).text()).toContain(cutoff)
    const messages: { id: string; content: { text?: string } }[] = await (await c.get(path + '/messages')).json()
    const main = JSON.stringify(messages)
    expect(main).toContain(cutoff)
    expect(main).not.toContain('Additional teammate turn')
    // The agent needs the same attribution as the drawer, without private
    // profile fields or messages that arrived after the reference cutoff.
    const token = proxyTokenFor(agent.slug)
    const card = messages.find((m) => m.content.text?.includes(cutoff))
    expect(card).toBeDefined()
    const readerPage = await a.get('/api/x-agent/sessions/' + sessionId + '/side-chat-references/' + card?.id, {
      headers: { Authorization: 'Bearer ' + token },
    })
    expect(readerPage.status()).toBe(200)
    const pageData = await readerPage.json()
    expect(pageData.hasNewerReplies).toBe(true)
    expect(pageData.turns).toHaveLength(2)
    expect(pageData.turns[0].sender).toEqual(sent[0].sender?.id === west.id ? west.name : graham.name)
    expect(pageData.turns[1].sender).toBeUndefined()
    expect((await a.patch(endpoint + '/access/' + graham.id, { data: { role: 'viewer' } })).ok()).toBeTruthy()
    expect([403, 404]).toContain((await b.post(child + '/messages', { data: { content: 'Denied' } })).status())
    expect((await b.get(child + '/transcript')).ok()).toBeTruthy()
    expect((await a.delete(endpoint + '/access/' + graham.id)).ok()).toBeTruthy()
    for (const suffix of ['', '/messages', '/transcript', '/stream']) {
      expect([403, 404]).toContain((await b.get(child + suffix, { timeout: 5000 })).status())
    }
    // Force an older page without spending any agent turns. Every server
    // message must appear once, and no page can expose the inherited prompt.
    if (iterations > 1) {
      for (let i = 0; i < 52; i++) {
        const response = await a.post(child + '/messages', {
          data: { content: 'Page sample ' + i, shouldQuery: false },
        })
        expect(response.status()).toBe(201)
      }
      const seen = new Set<string>()
      let cursor: string | null = null
      do {
        const url = child + '/transcript?limit=15' + (cursor ? '&cursor=' + cursor : '')
        const response = (await (await c.get(url)).json()) as {
          messages: { id: string; content: { text: string } }[]
          nextCursor: string | null
        }
        expect(response.messages.length).toBeLessThanOrEqual(15)
        expect(JSON.stringify(response.messages)).not.toContain('Draft the launch plan')
        for (const message of response.messages) {
          expect(seen.has(message.id)).toBe(false)
          seen.add(message.id)
        }
        cursor = response.nextCursor
      } while (cursor)
      expect(seen.size).toBe(sent.length + 52)
    }
    expect((await a.delete(path)).ok()).toBeTruthy()
    expect((await c.get(child + '/transcript')).status()).toBe(404)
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
    await page.getByTestId('start-side-chat').first().click()
    const panel = page.getByTestId('side-panel')
    const input = panel.getByTestId('message-input')
    const send = async (text: string) => {
      await input.fill(text)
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
    const root = endpoint + '/sessions/' + sessionId + '/side-chats/'
    expect(result.url()).toContain(root)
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
      data: { _callerSessionId: result.url().split(root)[1].split('/')[0] },
    })
    const card = panel.getByTestId('xagent-review-request')
    await expect(card).toBeVisible()
    await expect(page.getByTestId('xagent-review-request')).toHaveCount(1)
    await card.getByTestId('xagent-review-deny-btn').click()
    expect((await lookup).status()).toBe(403)
    await expect(slot).toHaveCount(0)
    await expect(main).toContainText('Unsent main draft')
    await send('Cancel this message before pickup after turn')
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
    await page.getByTestId('start-side-chat').first().click()
    const panel = page.getByTestId('side-panel')
    const peer = other.getByTestId('side-panel')
    const input = panel.getByTestId('message-input')
    const send = async (content: string) => {
      await input.fill(content)
      await input.press('Enter')
      await expect(panel.getByTestId('stop-button')).toBeVisible()
    }
    await send('Please work very slowly on the side report')
    await other.getByTestId('side-chat-count').click()
    const stopped = other.waitForResponse((r) => r.url().endsWith('/interrupt'))
    await peer.getByTestId('stop-button').click()
    const response = await stopped
    expect(response.ok()).toBeTruthy()
    expect(response.url()).toContain('/side-chats/')
    await expect(panel.getByTestId('stop-button')).toHaveCount(0)
    await expect(peer.getByTestId('stop-button')).toHaveCount(0)

    await send('Please work very slowly on a private update')
    await expect(peer.getByTestId('stop-button')).toBeVisible()
    expect((await page.request.delete(endpoint + '/access/' + member.id)).ok()).toBeTruthy()
    await expect(peer).toHaveCount(0, { timeout: 10000 })
    const transcript = response.url().replace(/interrupt$/, 'transcript')
    expect([403, 404]).toContain((await other.request.get(transcript)).status())
    await expect(panel).toContainText('Finished the slow work.', { timeout: 20000 })
    await expect(other.getByText('Finished the slow work.')).toHaveCount(0)

    // Reload the open drawer under a different signed-in account.
    await page.context().clearCookies()
    await page.context().addCookies(await outsider.context.cookies())
    await page.reload()
    await expect.poll(async () => (await (await page.request.get('/api/auth/get-session')).json()).user.id).toBe(outsider.id)
    expect([403, 404]).toContain((await page.request.get(transcript)).status())
    await expect(panel).toHaveCount(0)
    await expect(page.getByText(/private update/)).toHaveCount(0)
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
})
