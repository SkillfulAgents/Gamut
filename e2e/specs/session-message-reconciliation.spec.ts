import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { createAgent, createSession, gotoAgentSession, openAgentSession, uniqueName, waitForSessionIdle } from '../helpers/agents'
import { SessionPage } from '../pages/session.page'

async function conversation(page: Page, info: TestInfo) {
  const agent = await createAgent(page.request, uniqueName(info, 'Message history'))
  const other = await createSession(page.request, agent, 'Another conversation')
  const session = await createSession(page.request, agent, 'First conversation')
  await waitForSessionIdle(page.request, agent, session)
  await gotoAgentSession(page, agent, session)
  const chat = new SessionPage(page)
  await chat.waitForUserMessageCount(1)
  const api = `/api/agents/${agent.slug}/sessions/${session.id}`
  const messages = api + '/messages'
  const open = async (target: typeof session) => {
    await openAgentSession(page, agent, target)
    await expect(page).toHaveURL(new RegExp('/sessions/' + target.id + '$'))
  }
  return {
    agent, session, chat, api, messages,
    leave: () => open(other), back: () => open(session),
    copies: (text: string) => chat.getUserMessages().filter({ hasText: text }),
    startTurn: async () => {
      await chat.sendMessage('Please work very slowly while I check the details')
      await expect(chat.getStopButton()).toBeVisible()
      await expect(page.getByTestId('pending-user-message')).toHaveCount(0)
    },
    snapshot: async () => {
      const response = await page.request.get(messages + '?limit=300')
      expect(response.ok()).toBe(true)
      return await response.json() as {
        messages: { id: string; content: { text?: string } }[]
        pendingMessages: { uuid: string; content: string; queued: boolean; discarded?: boolean }[]
      }
    },
  }
}

// Playwright's eventual counts alone miss a duplicate for a single render.
// Sample each DOM commit from the first optimistic copy to the final row.
async function watchCopies(page: Page, text: string, expected: number) {
  const watch = await page.evaluateHandle(({ text, expected }) => {
    const counts: number[] = []
    const check = () => {
      const count = Array.from(document.querySelectorAll('[data-testid="message-user"]'))
        .filter((node) => node.textContent?.includes(text)).length
      if (count !== expected && counts.length < 10) counts.push(count)
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    check()
    return { counts, observer }
  }, { text, expected })
  return async () => {
    const counts = await watch.evaluate(({ counts, observer }) => {
      observer.disconnect()
      return counts
    })
    await watch.dispose()
    expect(counts, 'unexpected user-row counts during handoff').toEqual([])
  }
}

test.describe('sending, queue refresh and transcript handoff', () => {
  test.beforeEach(() => { test.slow() })

  test('a POST still in the browser survives session switches and a refresh, then an acknowledged queue survives reload', async ({ page }, info) => {
    const { chat, messages, startTurn, leave, back, copies, snapshot } = await conversation(page, info)
    await startTurn()
    const text = 'Check the Friday totals, hold until cancelled'
    const release = Promise.withResolvers<void>()
    await page.route('**' + messages, async (route) => {
      if (route.request().method() === 'POST') await release.promise
      await route.continue()
    })
    try {
      await chat.sendMessage(text)
      await expect(page.getByTestId('pending-user-message')).toContainText('Sending')
      await expect(page.getByTestId('cancel-queued-message')).toHaveCount(0)
      // A real page close would destroy a local-only send. Decline it
      // and continue through an in-app navigation in the same window.
      const warning = page.waitForEvent('dialog', { timeout: 3000 })
      await page.close({ runBeforeUnload: true })
      const dialog = await warning
      expect(dialog.type()).toBe('beforeunload')
      await dialog.dismiss()
      await leave()
      await expect(copies(text)).toHaveCount(0)
      const refreshed = page.waitForResponse((r) => r.url().includes(messages + '?') && r.ok())
      await back()
      await refreshed
      expect((await snapshot()).pendingMessages).toEqual([])
      await expect(page.getByTestId('pending-user-message')).toContainText('Stay here')
      await expect(copies(text)).toHaveCount(1)
    } finally {
      release.resolve()
    }
    const queued = page.getByTestId('queued-user-message')
    await expect(queued).toContainText('Queued')
    const { pendingMessages } = await snapshot()
    expect(pendingMessages).toMatchObject([{ queued: true, content: text }])
    expect(pendingMessages[0].uuid).toBeTruthy()

    await page.reload()
    await expect(queued).toContainText(text)
    await expect(copies(text)).toHaveCount(1)
    await queued.getByRole('button', { name: 'Cancel' }).click()
    await expect(copies(text)).toHaveCount(0)
    await expect(chat.getMessageInput()).toHaveText(text)
    expect((await snapshot()).pendingMessages).toEqual([])
    await leave()
    await back()
    await expect(copies(text)).toHaveCount(0)
    await expect(chat.getMessageInput()).toHaveText(text)
  })

  test('Back and Forward through app Home keep the client copy while the agent screen is unmounted', async ({ page }, info) => {
    const { chat, messages, copies } = await conversation(page, info)
    const text = 'Follow up when the auditor gets back'
    const release = Promise.withResolvers<void>()
    await page.route('**' + messages, async (route) => {
      if (route.request().method() === 'POST') await release.promise
      await route.continue()
    })
    const sent = page.waitForResponse((r) => r.url().endsWith(messages) && r.request().method() === 'POST')
    const home = page.getByTestId('home-button')
    try {
      await chat.sendMessage(text)
      await expect(copies(text)).toHaveCount(1)
      await home.click()
      await expect(home).toHaveAttribute('data-active', 'true')
      await expect(copies(text)).toHaveCount(0)
      await page.goBack()
      await expect(page.getByTestId('message-input')).toBeVisible()
      await expect(page.getByTestId('pending-user-message')).toContainText('Sending')
      await expect(copies(text)).toHaveCount(1)
      await page.goForward()
      await expect(home).toHaveAttribute('data-active', 'true')
    } finally {
      release.resolve()
    }
    expect((await sent).ok()).toBe(true)
    await page.goBack()
    await expect(copies(text)).toHaveCount(1)
    await expect(page.getByTestId('pending-user-message')).toHaveCount(0)
    await expect(copies(text)).toHaveCount(1)
  })

  test('a cancel response after switching sessions restores only the original composer, once', async ({ page }, info) => {
    const { chat, api, startTurn, leave, back, copies, snapshot } = await conversation(page, info)
    const text = 'Add the due date, hold until cancelled'
    await startTurn()
    await chat.sendMessage(text)
    const queued = page.getByTestId('queued-user-message')
    await expect(queued).toContainText('Queued')
    const [outstanding] = (await snapshot()).pendingMessages
    const cancel = api + '/queued-messages/' + outstanding.uuid
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    await page.route('**' + cancel, async (route) => {
      started.resolve()
      await release.promise
      await route.continue()
    })
    const answer = page.waitForResponse((r) => r.url().endsWith(cancel))
    try {
      await queued.getByRole('button', { name: 'Cancel' }).click()
      await started.promise
      await expect(queued.getByRole('button')).toBeDisabled()
      await chat.typeMessage('Later draft')
      await leave()
      await chat.typeMessage('Different session')
      expect((await snapshot()).pendingMessages).toMatchObject([{ uuid: outstanding.uuid }])
    } finally {
      release.resolve()
    }
    expect(await (await answer).json()).toEqual({ cancelled: true })
    await expect(chat.getMessageInput()).toHaveText('Different session')
    await back()
    await expect(copies(text)).toHaveCount(0)
    await expect(chat.getMessageInput()).toHaveText(text + ' Later draft', { useInnerText: true })
    expect((await snapshot()).pendingMessages).toEqual([])
    await leave()
    await expect(chat.getMessageInput()).toHaveText('Different session')
    await back()
    await expect(copies(text)).toHaveCount(0)
    await expect(chat.getMessageInput()).toHaveText(text + ' Later draft', { useInnerText: true })
  })

  test('the transcript arrives before the POST response without a missing or double-rendered message', async ({ page }, info) => {
    const { chat, messages, copies } = await conversation(page, info)
    const text = 'Put the figures in order'
    const release = Promise.withResolvers<void>()
    const accepted = Promise.withResolvers<string>()
    await page.route('**' + messages, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch()
      accepted.resolve((await response.json()).uuid)
      await release.promise
      await route.fulfill({ response })
    })
    const fetched = page.waitForResponse(async (r) => {
      if (!r.url().includes(messages + '?') || !r.ok()) return false
      const body = await r.json().catch(() => null)
      return body?.messages?.some((m: { content?: { text?: string } }) => m.content?.text === text)
    })
    await chat.sendMessage(text)
    await expect(copies(text)).toHaveCount(1)
    const verify = await watchCopies(page, text, 1)
    try {
      expect(await accepted.promise).toBeTruthy()
      await fetched
      await expect(page.getByTestId('pending-user-message')).toContainText('Sending')
      await expect(copies(text)).toHaveCount(1)
    } finally {
      release.resolve()
    }
    await expect(page.getByTestId('pending-user-message')).toHaveCount(0)
    await expect(copies(text)).toHaveCount(1)
    await verify()
  })

  test('the second identical send is acknowledged first after navigating back while the first response is withheld', async ({ page }, info) => {
    const { chat, messages, startTurn, leave, back, copies, snapshot } = await conversation(page, info)
    await startTurn()
    const text = 'Use the same header, hold until cancelled'
    const release = Promise.withResolvers<void>()
    const first = Promise.withResolvers<string>()
    let posts = 0
    await page.route('**' + messages, async (route) => {
      if (route.request().method() !== 'POST' || ++posts !== 1) return route.continue()
      const response = await route.fetch()
      first.resolve((await response.json()).uuid)
      await release.promise
      await route.fulfill({ response })
    })
    const queued = page.getByTestId('queued-user-message')
    const sending = page.getByTestId('pending-user-message')
    let verify: () => Promise<void>
    try {
      await chat.sendMessage(text)
      const uuid = await first.promise
      await leave()
      await back()
      await expect(sending).toContainText('Sending')
      await chat.sendMessage(text)
      await expect(queued).toHaveCount(1)
      await expect(sending).toContainText('Sending')
      await expect(copies(text)).toHaveCount(2)
      await expect(page.getByTestId('cancel-queued-message')).toHaveCount(1)
      verify = await watchCopies(page, text, 2)
      const { pendingMessages } = await snapshot()
      expect(pendingMessages.map((p) => p.uuid)).toEqual([uuid, expect.any(String)])
      expect(pendingMessages[1].uuid).not.toBe(uuid)
    } finally {
      release.resolve()
    }
    await expect(sending).toHaveCount(0)
    await expect(queued).toHaveCount(2)
    await expect(page.getByTestId('cancel-queued-message')).toHaveCount(2)
    await verify()
    await queued.last().getByRole('button', { name: 'Cancel' }).click()
    await expect(copies(text)).toHaveCount(1)
    await expect(chat.getMessageInput()).toHaveText(text)
    expect((await snapshot()).pendingMessages.map((p) => p.uuid)).toEqual([await first.promise])
  })

  test('identical queued sends each materialize exactly once through pickup and refresh', async ({ page }, info) => {
    const { chat, startTurn, copies, snapshot } = await conversation(page, info)
    await startTurn()
    const text = 'Include the comparison, pickup after turn'
    await chat.sendMessage(text)
    await expect(page.getByTestId('queued-user-message')).toHaveCount(1)
    await chat.sendMessage(text)
    await expect(page.getByTestId('queued-user-message')).toHaveCount(2)
    const verify = await watchCopies(page, text, 2)
    const ids = (await snapshot()).pendingMessages.map((p) => p.uuid)
    expect(new Set(ids).size).toBe(2)
    await expect(page.getByTestId('queued-user-message')).toHaveCount(0, { timeout: 20_000 })
    await expect(copies(text)).toHaveCount(2)
    await verify()
    const saved = await snapshot()
    expect(saved.pendingMessages).toEqual([])
    expect(saved.messages.filter((m) => m.content.text === text).map((m) => m.id)).toEqual(ids)
    await page.reload()
    await expect(copies(text)).toHaveCount(2)
  })

  test('return after the sent row has moved above the latest 300, then page back to it', async ({ page }, info) => {
    const { chat, messages, leave, back, copies, agent, session } = await conversation(page, info)
    const text = 'Original request before the long conversation'
    // No reader in this window can see the write before navigation. The
    // session list stays mounted with its local copy, as in SUP-1741.
    const reads = '**' + messages + '?*'
    await page.route(reads, (route) => route.abort())
    const accepted = page.waitForResponse((r) => r.url().endsWith(messages) && r.request().method() === 'POST')
    await chat.sendMessage(text)
    const { uuid } = await (await accepted).json()
    expect(uuid).toBeTruthy()
    await expect(page.getByTestId('pending-user-message')).toContainText('Sent')
    await leave()
    await page.unroute(reads)
    await waitForSessionIdle(page.request, agent, session)

    // These are real transcript-only appends, so the server pages by
    // actual JSONL offsets and also has to clear those outstanding sends.
    for (let i = 0; i < 310; i += 10) {
      await Promise.all(Array.from({ length: 10 }, async (_, j) => {
        const response = await page.request.post(messages, { data: { content: 'Later entry ' + (i + j), shouldQuery: false } })
        expect(response.ok()).toBe(true)
      }))
    }
    // Force the normal periodic full read. Neither the local send time
    // nor the server clock should have anything to do with its receipt.
    await page.clock.setFixedTime(new Date(Date.now() + 60 * 60 * 1000))
    // A stream invalidation on return can supersede a fetch after its
    // 200 headers. Only a finished request has a body the chat could use.
    const completedPage = async (which: 'latest' | 'earlier') => {
      const request = await page.waitForEvent('requestfinished', (r) => {
        const url = URL.parse(r.url())
        if (url?.pathname !== messages) return false
        const params = url.searchParams
        return which === 'earlier'
          ? params.has('cursor')
          : params.get('limit') === '300' && !params.has('cursor') && !params.has('after')
      })
      const response = await request.response()
      expect(response?.ok()).toBe(true)
      return response!.json()
    }
    const latestPage = completedPage('latest')
    await back()
    const latest = await latestPage
    expect(latest.messages).toHaveLength(300)
    expect(latest.nextCursor).toBeTruthy()
    expect(latest.messages.map((m: { id: string }) => m.id)).not.toContain(uuid)
    expect(latest.pendingMessages).toEqual([])
    await expect(copies('Later entry 309')).toHaveCount(1)
    await expect(copies(text)).toHaveCount(0)
    await expect(page.getByTestId('pending-user-message')).toHaveCount(0)
    const earlierPage = completedPage('earlier')
    const list = page.getByTestId('message-list')
    await list.hover()
    // A real scroll releases live-edge following before the prepend.
    // WebKit can otherwise pin a programmatic scroll back to the bottom.
    await page.mouse.wheel(0, -400)
    await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(100)
    await list.evaluate((el) => el.scrollTo({ top: 0 }))
    const earlier = await earlierPage
    expect(earlier.pendingMessages).toBeUndefined()
    expect(earlier.messages.filter((m: { id: string }) => m.id === uuid)).toHaveLength(1)
    await expect(copies(text)).toHaveCount(1)
    await expect(page.getByTestId('pending-user-message')).toHaveCount(0)
  })

  test('discard before acknowledgment, temporary recovery failure and manual retry restore just one draft', async ({ page }, info) => {
    const { chat, startTurn, messages, api, snapshot, copies, leave, back } = await conversation(page, info)
    await startTurn()
    const text = 'Keep the examples, hold until cancelled'
    const release = Promise.withResolvers<void>()
    const accepted = Promise.withResolvers<string>()
    await page.route('**' + messages, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch()
      accepted.resolve((await response.json()).uuid)
      await release.promise
      await route.fulfill({ response })
    })
    let attempts = 0
    await page.route('**' + api + '/queued-messages/*?discarded=true', async (route) => {
      if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'try again' } })
      await route.continue()
    })
    try {
      await chat.sendMessage(text)
      const uuid = await accepted.promise
      expect((await page.request.post(api + '/interrupt', { data: { scope: 'turn' } })).ok()).toBe(true)
      await expect.poll(async () => (await snapshot()).pendingMessages).toMatchObject([{ uuid, discarded: true }])
      await expect(page.getByTestId('pending-user-message')).toContainText('Sending')
      await expect(copies(text)).toHaveCount(1)
      expect(attempts).toBe(0)
    } finally {
      release.resolve()
    }
    const retry = page.getByRole('button', { name: 'Restore to draft' })
    await expect(retry).toBeEnabled()
    await expect(copies(text)).toHaveCount(1)
    await expect(chat.getMessageInput()).toHaveText('')
    expect(attempts).toBe(1)
    await retry.click()
    await expect(copies(text)).toHaveCount(0)
    await expect(chat.getMessageInput()).toHaveText(text)
    await leave()
    await back()
    await expect(chat.getMessageInput()).toHaveText(text)
    expect(attempts).toBe(2)
    expect((await snapshot()).pendingMessages).toEqual([])
  })

  test('two messages discarded while away return once, in order, preserving newer draft text', async ({ page }, info) => {
    const { chat, api, startTurn, leave, back, copies, snapshot } = await conversation(page, info)
    const text = 'Send the invoice, hold until cancelled'
    const second = 'Then file the receipt, hold until cancelled'
    await startTurn()
    await chat.sendMessage(text)
    await expect(page.getByTestId('queued-user-message')).toContainText('Queued')
    await chat.sendMessage(second)
    await expect(page.getByTestId('queued-user-message')).toHaveCount(2)
    await chat.typeMessage('Newer notes')
    await leave()
    await chat.typeMessage('Unrelated draft')
    const stop = await page.request.post(api + '/interrupt', { data: { scope: 'turn' } })
    expect(stop.ok()).toBe(true)
    await expect.poll(async () => (await snapshot()).pendingMessages).toMatchObject([
      { content: text, discarded: true }, { content: second, discarded: true },
    ])
    await expect(chat.getMessageInput()).toHaveText('Unrelated draft')
    await back()
    await expect(chat.getMessageInput()).toHaveText([text, second, 'Newer notes'].join(' '), { useInnerText: true })
    await expect(copies(text)).toHaveCount(0)
    await expect(copies(second)).toHaveCount(0)
    expect((await snapshot()).pendingMessages).toEqual([])
    await leave()
    await expect(chat.getMessageInput()).toHaveText('Unrelated draft')
    await back()
    await expect(chat.getMessageInput()).toHaveText([text, second, 'Newer notes'].join(' '), { useInnerText: true })
  })

  test('a POST rejected after leaving restores the old text without replacing the new draft', async ({ page }, info) => {
    const { chat, messages, leave, back, copies } = await conversation(page, info)
    const text = 'Rejected before delivery'
    const release = Promise.withResolvers<void>()
    await page.route('**' + messages, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await release.promise
      await route.fulfill({ status: 400, json: { error: 'Message was refused' } })
    })
    try {
      await chat.sendMessage(text)
      await expect(page.getByTestId('pending-user-message')).toContainText('Sending')
      // Returning mounts a new composer while the former one still
      // awaits the request. A failure must preserve both drafts.
      await leave()
      await back()
      await chat.typeMessage('Keep this too')
      await leave()
      await expect(copies(text)).toHaveCount(0)
    } finally {
      release.resolve()
    }
    await back()
    await expect(copies(text)).toHaveCount(0)
    await expect(chat.getMessageInput()).toHaveText(text + ' Keep this too', { useInnerText: true })
  })
})
