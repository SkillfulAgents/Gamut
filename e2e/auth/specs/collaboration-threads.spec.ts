import { test as base, expect, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { AppPage } from '../../pages/app.page'

const MOCK_ANSWER = 'This is a mock response from the E2E test container.'

interface Person { id: string; name: string; context: BrowserContext }
interface Thread { id: string; isActive: boolean; agentJoined: boolean }
interface Message { id: string; type: string; content: { text: string } }
interface Shared {
  /** The first owns the agent and drives `page`. Each of the others has a browser of their own and no access yet. */
  people: Person[]
  agentName: string
  slug: string
  endpoint: string
  sessionId: string
  threads: () => Promise<Thread[]>
  /** What a session's transcript holds, a thread's included. */
  messages: (sessionId: string) => Promise<Message[]>
  grantAccess: (person: Person, role: 'user' | 'viewer') => Promise<void>
  /** A thread on the agent's answer holding one reply between people, made through the API. Answers its id. */
  startThread: (reply: string) => Promise<string>
}

const test = base.extend<{ shareSession: (...names: string[]) => Promise<Shared> }>({
  /** Signs people up, and gives the first of them an agent whose one session holds a request and its answer. */
  shareSession: async ({ browser, page, baseURL }, provide) => {
    const contexts: BrowserContext[] = []
    await provide(async (...names) => {
      const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`
      const people: Person[] = []
      for (const [index, name] of names.entries()) {
        const context = index === 0 ? page.context() : await browser.newContext({ baseURL })
        if (index > 0) contexts.push(context)
        const signedUp = await context.request.post('/api/auth/sign-up/email', {
          // A word of their own in each name, so `@<word>` finds exactly one person.
          data: { name: `${name} ${name[0]}${stamp}`, email: `threads-${stamp}-${index}@example.test`, password: 'CollaborationTesting123!' },
        })
        expect(signedUp.ok()).toBeTruthy()
        const { user } = await signedUp.json() as { user: { id: string; name: string } }
        people.push({ id: user.id, name: user.name, context })
        expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
      }
      const agentName = `Threads ${stamp}`
      const created = await page.request.post('/api/agents', { data: { name: agentName } })
      expect(created.ok()).toBeTruthy()
      const { slug } = await created.json() as { slug: string }
      const endpoint = `/api/agents/${slug}`
      const session = await page.request.post(`${endpoint}/sessions`, { data: { message: 'Draft the launch plan' } })
      expect(session.ok()).toBeTruthy()
      const { id: sessionId } = await session.json() as { id: string }
      const messages = async (id: string) => await (await page.request.get(`${endpoint}/sessions/${id}/messages`)).json() as Message[]
      const answer = async () => (await messages(sessionId)).find((message) => message.type === 'assistant')
      await expect.poll(answer, { timeout: 30_000 }).toBeTruthy()
      return {
        people, agentName, slug, endpoint, sessionId, messages,
        threads: async () => (await (await page.request.get(`${endpoint}/sessions/${sessionId}/threads`)).json() as { threads: Thread[] }).threads,
        grantAccess: async (person, role) => {
          expect((await page.request.post(`${endpoint}/access`, { data: { userId: person.id, role } })).status()).toBe(201)
        },
        startThread: async (reply) => {
          const thread = await page.request.post(`${endpoint}/sessions/${sessionId}/threads`, { data: { anchorMessageUuid: (await answer())!.id } })
          expect(thread.status()).toBe(201)
          const { id } = await thread.json() as { id: string }
          expect((await page.request.post(`${endpoint}/sessions/${id}/messages`, { data: { content: reply, shouldQuery: false } })).ok()).toBeTruthy()
          return id
        },
      }
    })
    await Promise.all(contexts.map((context) => context.close()))
  },
})

async function openSession(page: Page, shared: Shared, sessionId = shared.sessionId) {
  const app = new AppPage(page)
  await app.goto()
  // A cold dev server compiles the app on the first load.
  await app.waitForAppLoaded(60_000)
  await page.goto(`/agents/${shared.slug}/sessions/${sessionId}`)
  await expect(page.getByTestId('message-assistant').first()).toBeVisible({ timeout: 30_000 })
}

/** Chooses Reply under a message of the main chat. Answers the drawer and its reply box. */
async function replyTo(page: Page, message: Locator) {
  await message.hover()
  await message.getByTestId('reply-in-thread').click()
  const drawer = page.getByTestId('thread-panel')
  const box = drawer.getByTestId('thread-reply-input')
  await expect(box).toBeFocused()
  return { drawer, box }
}

async function sendReply(box: Locator, text: string) {
  await box.pressSequentially(text)
  await box.press('Enter')
  await expect(box).toHaveText('')
}

/** Holds the request that creates a thread in this session until the returned function is called. */
async function holdThreadCreation(page: Page, shared: Shared) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route(`**${shared.endpoint}/sessions/${shared.sessionId}/threads`, async (route) => {
    if (route.request().method() === 'POST') await gate
    await route.continue()
  })
  return release
}

const inOrder = (...texts: string[]) => texts.map((text) => new RegExp(text))

test('a reply to an answer asks the agent in the drawer, and the agent stays for plain replies but not for one to a teammate', async ({ page, shareSession }) => {
  test.setTimeout(120_000)
  const shared = await shareSession('Wren', 'Gale')
  const [, gale] = shared.people
  await shared.grantAccess(gale, 'user')
  await openSession(page, shared)
  const main = page.getByTestId('message-list')
  const answer = main.getByTestId('message-assistant')
  const { drawer, box } = await replyTo(page, answer)
  const replies = drawer.getByTestId('thread-reply')
  const answers = drawer.getByTestId('thread-agent-reply')

  await test.step('the reply starts addressed to the agent and shows before anything is sent', async () => {
    await expect(drawer.getByTestId('thread-parent')).toContainText(MOCK_ANSWER)
    await expect(box.getByTestId('agent-mention')).toContainText(shared.agentName)
    const release = await holdThreadCreation(page, shared)
    await sendReply(box, 'which part is riskiest')
    await expect(replies).toHaveText(inOrder('which part is riskiest'))
    expect(await shared.threads()).toEqual([])
    release()
  })

  await test.step('the agent answers in the drawer, and the main chat only gains a badge', async () => {
    await expect(answers).toHaveText(inOrder(MOCK_ANSWER), { timeout: 30_000 })
    await expect(replies).toHaveCount(1)
    await expect(answer.getByTestId('thread-summary')).toContainText('1 thread')
    await expect(main.getByTestId('message-user')).toHaveCount(1)
    await expect(answer).toHaveCount(1)
  })

  await test.step('a plain follow-up reaches the agent', async () => {
    await expect(box.getByTestId('agent-mention')).toHaveCount(0)
    await sendReply(box, 'and the second riskiest')
    await expect(answers).toHaveCount(2, { timeout: 30_000 })
  })

  await test.step('a reply that opens on a teammate is for the teammate alone', async () => {
    await box.pressSequentially(`@${gale.name.split(' ')[1]}`)
    await box.press('Enter')
    await expect(box.getByTestId('user-mention')).toContainText(gale.name)
    await box.pressSequentially('do you agree')
    await expect(drawer.getByTestId('mention-notify-only-hint')).toBeVisible()
    await box.press('Enter')
    // Stored, and marked as not read by the agent.
    await expect(replies.last().getByTestId('user-mention')).toContainText(gale.name)
    await expect(drawer.getByTestId('mention-notified')).toBeVisible()
    expect(await shared.threads()).toMatchObject([{ isActive: false, agentJoined: true }])
    // The next plain reply is answered, and that is the only new answer.
    await sendReply(box, 'never mind, go on')
    await expect(answers).toHaveCount(3, { timeout: 30_000 })
    await expect(replies).toHaveCount(4)
    expect(await shared.messages(shared.sessionId)).toHaveLength(2)
  })
})

test('two people talk in a thread on a person\'s message, live, without the agent', async ({ page, shareSession }) => {
  test.setTimeout(120_000)
  const shared = await shareSession('Wren', 'Gale')
  const [wren, gale] = shared.people
  await shared.grantAccess(gale, 'user')
  await openSession(page, shared)
  const galePage = await gale.context.newPage()
  await openSession(galePage, shared)

  const { drawer, box } = await replyTo(page, page.getByTestId('message-user'))
  // Nothing suggests the agent under a person's message.
  await expect(box.getByTestId('agent-mention')).toHaveCount(0)
  await sendReply(box, 'Is the launch date settled')
  const replies = drawer.getByTestId('thread-reply')
  await expect(replies).toHaveCount(1)

  // The badge reaches Gale's open page, and each reply the other's open drawer.
  await galePage.getByTestId('message-user').getByTestId('thread-summary').click({ timeout: 15_000 })
  const galeDrawer = galePage.getByTestId('thread-panel')
  const galeReplies = galeDrawer.getByTestId('thread-reply')
  await expect(galeReplies).toHaveText(inOrder('Is the launch date settled'))
  await sendReply(galeDrawer.getByTestId('thread-reply-input'), 'Not yet, legal has it')
  await expect(replies).toHaveText(inOrder('Is the launch date settled', 'Not yet, legal has it'), { timeout: 15_000 })
  await sendReply(box, 'Then I will hold the announcement')
  await expect(galeReplies).toHaveText(inOrder('launch date settled', 'legal has it', 'hold the announcement'), { timeout: 15_000 })
  await expect(galeReplies.getByTestId('thread-entry-author')).toHaveText([wren.name, gale.name, wren.name])

  // The agent was never asked: no answer anywhere, and the thread never counts as working or joined.
  expect(await shared.threads()).toMatchObject([{ isActive: false, agentJoined: false }])
  for (const side of [drawer, galeDrawer]) {
    await expect(side.getByTestId('thread-agent-reply')).toHaveCount(0)
    await expect(side.getByTestId('thread-streaming')).toHaveCount(0)
    await side.getByRole('button', { name: 'Back to threads' }).click()
    await expect(side.getByTestId('thread-row')).toHaveCount(1)
    await expect(side.getByTestId('thread-row')).not.toContainText('Working')
  }
  await expect(page.getByTestId('message-assistant')).toHaveCount(1)

  // With the thread closed on Wren's side, Gale's next reply marks it unread for Wren, on its row and on the message.
  await galeDrawer.getByTestId('thread-row').click()
  await sendReply(galeDrawer.getByTestId('thread-reply-input'), 'Legal signed off')
  await expect(drawer.getByTestId('thread-row')).toContainText('Unread', { timeout: 15_000 })
  await expect(page.getByTestId('message-user').getByTestId('thread-unread')).toBeVisible()
  // Opening it reads it.
  await drawer.getByTestId('thread-row').click()
  await expect(page.getByTestId('message-user').getByTestId('thread-unread')).toHaveCount(0, { timeout: 15_000 })
})

test('replies written quickly with the agent\'s mention removed arrive in order, and the agent stays out', async ({ page, shareSession }) => {
  test.setTimeout(90_000)
  const shared = await shareSession('Wren')
  await openSession(page, shared)
  const { drawer, box } = await replyTo(page, page.getByTestId('message-assistant'))
  await expect(box.getByTestId('agent-mention')).toHaveCount(1)
  await box.press('ControlOrMeta+a')
  await box.press('Backspace')
  await expect(box.getByTestId('agent-mention')).toHaveCount(0)

  // All three are written before the first has left.
  const release = await holdThreadCreation(page, shared)
  const written = ['First thought', 'Second thought', 'Third thought']
  for (const text of written) await sendReply(box, text)
  const replies = drawer.getByTestId('thread-reply')
  await expect(replies).toHaveText(inOrder(...written))
  release()

  // The transcript holds them in the order written, and the drawer still shows one entry for each.
  await expect.poll(async () => {
    const [thread] = await shared.threads()
    return thread ? (await shared.messages(thread.id)).map((message) => message.content.text).filter((text) => text.includes('thought')) : []
  }, { timeout: 15_000 }).toEqual(written)
  await expect(replies).toHaveText(inOrder(...written))
  await expect(drawer.getByTestId('thread-reply-failed')).toHaveCount(0)
  await expect(drawer.getByTestId('thread-agent-reply')).toHaveCount(0)
  expect(await shared.threads()).toMatchObject([{ isActive: false, agentJoined: false }])
})

test('replies written while the agent is answering join its turn in order', async ({ page, shareSession }) => {
  test.setTimeout(90_000)
  const shared = await shareSession('Wren')
  await openSession(page, shared)
  const { drawer, box } = await replyTo(page, page.getByTestId('message-assistant'))
  // The mock takes five seconds over this one, and answers each reply that arrives meanwhile.
  await sendReply(box, 'work slowly on the plan')
  await expect(drawer.getByTestId('thread-streaming')).toBeVisible({ timeout: 15_000 })
  await sendReply(box, 'Second thought')
  await sendReply(box, 'Third thought')

  const replies = drawer.getByTestId('thread-reply')
  await expect(replies).toHaveText(inOrder('work slowly on the plan', 'Second thought', 'Third thought'))
  await expect(drawer.getByTestId('thread-agent-reply')).toHaveText(
    inOrder('Adjusting based on: Second thought', 'Adjusting based on: Third thought', 'Finished the slow work'),
    { timeout: 30_000 },
  )
  await expect(replies).toHaveText(inOrder('work slowly on the plan', 'Second thought', 'Third thought'))
  await expect(drawer.getByTestId('thread-reply-failed')).toHaveCount(0)
})

test('a reply that fails to send stays in the drawer to be sent again', async ({ page, shareSession }) => {
  test.setTimeout(90_000)
  const shared = await shareSession('Wren')
  const threadId = await shared.startThread('A thread to reply in')
  await openSession(page, shared)
  await page.getByTestId('message-assistant').getByTestId('thread-summary').click()
  const drawer = page.getByTestId('thread-panel')
  const replies = drawer.getByTestId('thread-reply')
  await expect(replies).toHaveCount(1)

  await page.route(`**${shared.endpoint}/sessions/${threadId}/messages`, (route) => route.fulfill({ status: 503 }), { times: 1 })
  await sendReply(drawer.getByTestId('thread-reply-input'), 'This one hits a bad connection')
  const failed = drawer.getByTestId('thread-reply-failed')
  await expect(failed).toContainText('Not sent.')
  await expect(replies).toHaveCount(2)
  await failed.getByRole('button', { name: 'Try again' }).click()
  await expect(failed).toHaveCount(0)
  await expect(replies).toHaveText(inOrder('A thread to reply in', 'This one hits a bad connection'))
  await expect.poll(async () => (await shared.messages(threadId)).filter((message) => message.content.text.includes('bad connection')).length).toBe(1)
})

test('a viewer reads a thread without a reply box, and someone without access cannot open it', async ({ shareSession }) => {
  test.setTimeout(120_000)
  const shared = await shareSession('Wren', 'Vera', 'Otis')
  const [, viewer, outsider] = shared.people
  await shared.grantAccess(viewer, 'viewer')
  const threadId = await shared.startThread('Only the team should read this')

  const viewerPage = await viewer.context.newPage()
  await openSession(viewerPage, shared)
  const answer = viewerPage.getByTestId('message-assistant')
  await answer.getByTestId('thread-summary').click()
  const drawer = viewerPage.getByTestId('thread-panel')
  await expect(drawer.getByTestId('thread-reply')).toHaveText(inOrder('Only the team should read this'))
  await expect(drawer.getByTestId('thread-reply-input')).toHaveCount(0)
  await answer.hover()
  await expect(viewerPage.getByTestId('reply-in-thread')).toHaveCount(0)
  expect((await viewer.context.request.post(`${shared.endpoint}/sessions/${threadId}/messages`, { data: { content: 'Let me in' } })).status()).toBe(403)

  for (const path of [`sessions/${shared.sessionId}/threads`, `sessions/${threadId}/messages`]) {
    expect((await outsider.context.request.get(`${shared.endpoint}/${path}`)).status()).toBe(403)
  }
  const outsiderPage = await outsider.context.newPage()
  await outsiderPage.goto(`/agents/${shared.slug}/sessions/${shared.sessionId}?thread=${threadId}`)
  await expect(outsiderPage.getByTestId('agent-not-found')).toBeVisible({ timeout: 60_000 })
  await expect(outsiderPage.getByTestId('thread-panel')).toHaveCount(0)
})

test('a thread\'s own address opens its parent with the drawer on it, and the sidebar lists only the parent', async ({ page, shareSession }) => {
  test.setTimeout(90_000)
  const shared = await shareSession('Wren')
  const threadId = await shared.startThread('Reached by its own link')
  await openSession(page, shared, threadId)

  await expect(page).toHaveURL(new RegExp(`/agents/${shared.slug}/sessions/${shared.sessionId}$`))
  const drawer = page.getByTestId('thread-panel')
  await expect(drawer.getByTestId('thread-replies')).toHaveAttribute('data-thread-session', threadId)
  await expect(drawer.getByTestId('thread-reply')).toHaveText(inOrder('Reached by its own link'))

  await expect(page.getByTestId(`session-item-${shared.sessionId}`)).toBeVisible()
  await expect(page.getByTestId(`session-item-${threadId}`)).toHaveCount(0)
  const sessions = await (await page.request.get(`${shared.endpoint}/sessions`)).json() as Array<{ id: string }>
  expect(sessions.map((session) => session.id)).toEqual([shared.sessionId])
})

test('Reply in main puts the thread in the main message box, and the sent message opens the thread again', async ({ page, shareSession }) => {
  test.setTimeout(90_000)
  const shared = await shareSession('Wren')
  const threadId = await shared.startThread('Legal wants one more day')
  await openSession(page, shared, threadId)
  const drawer = page.getByTestId('thread-panel')
  await expect(drawer.getByTestId('thread-reply')).toHaveText(inOrder('Legal wants one more day'))

  await drawer.getByTestId('reply-in-main').click()
  await expect(drawer).toHaveCount(0)
  const input = page.getByTestId('message-input')
  await expect(input.getByTestId('thread-chip')).toBeVisible()
  // As after a quote: the message box has the focus, and typing goes on after the chip.
  await expect(input).toBeFocused()
  await page.keyboard.type(' can we move the date')
  await expect(input).toContainText('can we move the date')

  // The chip opens its thread from the message box too.
  await input.getByTestId('thread-chip').click()
  await expect(page.getByTestId('thread-panel').getByTestId('thread-replies')).toHaveAttribute('data-thread-session', threadId)
  await input.press('Enter')
  const sent = page.getByTestId('message-user').last()
  await expect(sent).toContainText('can we move the date')
  // The agent is told which session to read; the person sees the chip.
  await expect(sent).not.toContainText('read-session.py')
  await expect.poll(async () => {
    const page20 = await (await page.request.get(`${shared.endpoint}/sessions/${shared.sessionId}/messages?limit=20`)).json() as { messages: Array<{ type: string; content: { text: string } }> }
    return page20.messages.filter((message) => message.type === 'user').at(-1)?.content.text
  }).toContain(`read-session.py ${threadId} --since-fork`)

  await sent.getByTestId('sent-thread-chip').click()
  await expect(page.getByTestId('thread-panel').getByTestId('thread-replies')).toHaveAttribute('data-thread-session', threadId)
})
