import { test, expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test'
import { AgentPage } from '../pages/agent.page'
import { SessionPage } from '../pages/session.page'
import { mockRecorder } from '../helpers/mock-recorder'
import {
  createAgent,
  createSession,
  findSessionWithUserMessage,
  getAgentItem,
  gotoAgentHome,
  uniqueName,
  uniqueSuffix,
  waitForCurrentSessionId,
  waitForPendingProxyReview,
  waitForSessionIdle,
  type TestAgent,
  type TestSession,
} from '../helpers/agents'

test('self-invocation follow-ups keep both workers awaiting input before either chat opens', async ({ page, request }, testInfo) => {
  test.setTimeout(60000)
  const agent = await createAgent(request, uniqueName(testInfo, 'Coordinator'))
  const parent = await createSession(request, agent, 'Coordinate the review')
  await waitForSessionIdle(request, agent, parent)
  const recorder = mockRecorder<{ type: string; agentSlug: string; proxyToken?: string; sessionId?: string; content?: string }>()
  const start = await recorder.waitFor(r => r.type === 'container_start' && r.agentSlug === agent.slug && !!r.proxyToken)
  const invoke = async (prompt: string, sessionId?: string): Promise<string> => {
    const response = await request.post('/api/x-agent/invoke', {
      headers: { Authorization: `Bearer ${start.proxyToken}` },
      data: { _callerSessionId: parent.id, prompt, sessionId },
    })
    expect(response.status()).toBe(200)
    return (await response.json()).sessionId
  }
  const path = `/agents/${agent.slug}/sessions`
  const status = async (id: string) => (await request.get(`/api${path}/${id}`)).json()
  const login = await invoke('ask login')
  const question = await invoke('ask question')
  for (const id of [login, question]) {
    await expect.poll(() => status(id)).toMatchObject({ isAwaitingInput: true })
  }

  // Plain text queues behind the login and question. Reading a child's
  // messages would recover a lost request and mask the regression.
  await invoke('Stop this run', login)
  await invoke('Please proceed', question)
  for (const id of [login, question]) {
    expect(await status(id)).toMatchObject({ isActive: true, isAwaitingInput: true })
  }
  await waitForSessionIdle(request, agent, parent)
  await gotoAgentHome(page, agent)
  const home = page.getByTestId('home-recent-sessions')
  await expect(home.getByLabel('needs input')).toHaveCount(2)
  await page.goto(`${path}/${parent.id}`)
  await expect(page.getByTestId('activity-indicator-header')).toContainText('Waiting for')
  await expect(page.getByTestId('agent-call-activity-row').getByLabel('Waiting for input')).toHaveCount(2)
  await page.getByTestId('tray-show').click()
  await page.getByTestId('tray-empty-invoked-agents').click()
  const tray = page.getByTestId('agent-sessions-tray')
  await expect(tray.getByRole('link', { name: /Input Needed/ })).toHaveCount(2)

  // Answer the second request first. Only its wait should close.
  await page.goto(`${path}/${question}`)
  const worker = new SessionPage(page)
  await worker.waitForQuestionRequest()
  await worker.answerQuestion('PostgreSQL')
  await expect.poll(async () => (await status(parent.id)).waitingOn, { timeout: 15000 }).toMatchObject([{ sessionId: login }])
  await page.goto(`${path}/${login}`)
  await page.getByTestId('login-decline').click()
  await expect.poll(async () => (await status(parent.id)).waitingOn, { timeout: 15000 }).toEqual([])
  for (const id of [login, question]) {
    await recorder.waitFor(r => r.type === 'sendMessage' && r.sessionId === parent.id && !!r.content?.includes(`session ${id}) finished:`))
  }
})

test.describe('Awaiting Input Status', () => {
  let agentPage: AgentPage
  let sessionPage: SessionPage
  let agent: TestAgent

  test.describe.configure({ timeout: 45000 })

  test.beforeEach(async ({ page, request }, testInfo) => {
    agentPage = new AgentPage(page)
    sessionPage = new SessionPage(page)

    agent = await createAgent(request, uniqueName(testInfo, 'Status Agent'))
    await gotoAgentHome(page, agent)
  })

  async function sendScenarioMessage(
    page: Page,
    request: APIRequestContext,
    testInfo: TestInfo,
    trigger: string,
  ): Promise<TestSession> {
    const message = `${trigger} ${uniqueSuffix(testInfo)}`
    await sessionPage.sendMessage(message)
    const session = await findSessionWithUserMessage(request, agent, message)

    await expect.poll(() => page.url().includes(session.id), { timeout: 15000 }).toBe(true)

    return session
  }

  async function resolveActiveParallelRequest() {
    const active = await sessionPage.getActiveRequestType()

    if (active === 'secret') {
      await sessionPage.provideSecret('postgres://localhost:5432/db', 'DATABASE_URL')
      await expect(sessionPage.getSecretRequests()).toHaveCount(0, { timeout: 10000 })
      return 'secret' as const
    }

    if (active === 'question') {
      await sessionPage.answerQuestion('AWS')
      await expect(sessionPage.getQuestionRequests()).toHaveCount(0, { timeout: 10000 })
      return 'question' as const
    }

    throw new Error(`Expected an active request card, found ${active}`)
  }

  test('agent status shows awaiting_input during secret request', async ({ page, request }, testInfo) => {
    // "ask secret" triggers UserInputRequestScenario with mcp__user-input__request_secret
    await sendScenarioMessage(page, request, testInfo, 'ask secret')

    // Wait for the secret request UI to appear
    await sessionPage.waitForSecretRequest('OPENAI_API_KEY')

    // Agent status in main content should show awaiting_input
    await agentPage.waitForStatus('awaiting_input', 15000)

    // Activity indicator should show "Waiting for input..."
    const indicator = sessionPage.getActivityIndicator()
    await expect(indicator).toContainText('Waiting for input...')

    // Provide the secret to resolve the awaiting_input state
    await sessionPage.provideSecret('sk-test-12345', 'OPENAI_API_KEY')

    // Secret request should disappear
    await expect(sessionPage.getSecretRequests()).toHaveCount(0, { timeout: 10000 })

    // Session should complete — status should no longer be awaiting_input
    await sessionPage.waitForInputEnabled(15000)
    await agentPage.waitForStatus('idle', 15000)
  })

  test('agent status shows awaiting_input during question request', async ({ page, request }, testInfo) => {
    await sendScenarioMessage(page, request, testInfo, 'ask question')

    await sessionPage.waitForQuestionRequest()

    // Status should be awaiting_input
    await agentPage.waitForStatus('awaiting_input', 15000)

    // Answer the question
    await sessionPage.answerQuestion('PostgreSQL')

    await expect(sessionPage.getQuestionRequests()).toHaveCount(0, { timeout: 10000 })

    // Session should complete
    await sessionPage.waitForInputEnabled(15000)
    await agentPage.waitForStatus('idle', 15000)
  })

  test('invoked-session input links follow the waiting session and clear live after answering', async ({ page, request }, testInfo) => {
    const sibling = await createSession(request, agent, 'File the summary')
    const child = await sendScenarioMessage(page, request, testInfo, 'ask question')
    await sessionPage.waitForQuestionRequest()
    const caller = await createAgent(request, uniqueName(testInfo, 'Caller'))
    const parent = await createSession(request, caller, 'Coordinate the review')
    const parentPath = `/agents/${caller.slug}/sessions/${parent.id}`
    const childPath = `/agents/${agent.slug}/sessions/${child.id}`

    // Seed the invocation relationship on each side. The sessions, pending
    // question, answer, and status events run through the normal host.
    await page.route(`**/api${parentPath}/invocations?*`, route => route.fulfill({ json: [
      { agentSlug: agent.slug, sessionId: child.id, prompt: 'Choose a database', calledAt: '2026-01-02' },
      { agentSlug: agent.slug, sessionId: sibling.id, prompt: 'File the summary', calledAt: '2026-01-01' },
    ] }))
    await page.route(`**/api${childPath}`, async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), invokedByAgentSlug: caller.slug } })
    })
    await page.goto(parentPath)
    await page.getByTestId('tray-show').click()
    await page.getByTestId('tray-empty-invoked-agents').click()
    const tray = page.getByTestId('agent-sessions-tray')
    const inputLink = tray.getByRole('link', { name: /Input Needed/ })
    await expect(tray.getByTestId('agent-sessions-done')).toContainText('File the summary')
    await expect(inputLink).toHaveCount(1)
    await expect(inputLink).toHaveAttribute('href', childPath)
    await inputLink.click()
    await expect(page).toHaveURL(url => url.pathname === childPath)
    await sessionPage.waitForQuestionRequest()
    // The child session has no back control of its own (its caller is a header crumb), so the browser's.
    await page.goBack()
    await expect(page).toHaveURL(url => url.pathname === parentPath)
    const row = tray.getByTestId('agent-sessions-list-row').filter({ hasText: 'Choose a database' })
    await row.click()
    await expect(tray.getByTestId('agent-call-status')).toHaveText('Waiting for input')
    await expect(inputLink).toBeInViewport({ ratio: 1 })
    await inputLink.click()
    await expect(page).toHaveURL(url => url.pathname === childPath)
    await page.goBack()
    await expect(page).toHaveURL(url => url.pathname === parentPath)
    await expect(tray.getByTestId('agent-call-status')).toHaveText('Waiting for input')
    const childPage = await page.context().newPage()
    await childPage.goto(childPath)
    const childSession = new SessionPage(childPage)
    await childSession.waitForQuestionRequest()
    await childSession.answerQuestion('PostgreSQL')
    await expect(inputLink).toHaveCount(0)
    await expect(tray.getByTestId('agent-call-status')).toHaveText('Idle')
    await tray.getByTestId('agent-call-back').click()
    await expect(tray.getByTestId('agent-sessions-done')).toContainText('Choose a database')
    await expect(inputLink).toHaveCount(0)
    // The final tray refresh can still be fetching the child as the page closes.
    await page.unrouteAll({ behavior: 'wait' })
  })

  test('parallel requests: status stays awaiting_input until all resolved', async ({ page, request }, testInfo) => {
    // "ask parallel" triggers secret + question simultaneously
    await sendScenarioMessage(page, request, testInfo, 'ask parallel')

    // Both requests end up stacked (only one visible at a time). Wait for both to exist.
    await sessionPage.waitForSecretRequest('DATABASE_URL', 20000)
    await sessionPage.waitForQuestionRequest(20000)

    // Status should be awaiting_input
    await agentPage.waitForStatus('awaiting_input', 15000)

    // Resolve whichever card is visible first. The agent must still be awaiting
    // input until the second card is also resolved.
    const firstResolved = await resolveActiveParallelRequest()
    if (firstResolved === 'secret') {
      await expect(sessionPage.getQuestionRequests()).toHaveCount(1, { timeout: 10000 })
      await expect(sessionPage.getQuestionRequests().first()).toBeVisible()
    } else {
      await expect(sessionPage.getSecretRequests()).toHaveCount(1, { timeout: 10000 })
      await expect(sessionPage.getSecretRequests().first()).toBeVisible()
    }
    await agentPage.waitForStatus('awaiting_input', 15000)

    await resolveActiveParallelRequest()

    await expect(sessionPage.getSecretRequests()).toHaveCount(0, { timeout: 10000 })
    await expect(sessionPage.getQuestionRequests()).toHaveCount(0, { timeout: 10000 })

    // Session should complete
    await sessionPage.waitForInputEnabled(15000)
    await agentPage.waitForStatus('idle', 15000)
  })

  test('declined input clears awaiting_input status', async ({ page, request }, testInfo) => {
    await sendScenarioMessage(page, request, testInfo, 'ask secret')

    await sessionPage.waitForSecretRequest('OPENAI_API_KEY')
    await agentPage.waitForStatus('awaiting_input', 15000)

    // Decline the secret
    await sessionPage.declineSecret('OPENAI_API_KEY')

    await expect(sessionPage.getSecretRequests()).toHaveCount(0, { timeout: 10000 })

    // Session should complete — status should clear
    await sessionPage.waitForInputEnabled(15000)
    await agentPage.waitForStatus('idle', 15000)
  })

  test('a parked proxy review flags a session that starts after it', async ({ page, request }, testInfo) => {
    // Session 1 parks an agent-scoped proxy review (real ReviewManager).
    // The review scenario persists its user message only after the decision,
    // so wait on the session id from the URL, not on the transcript.
    await sessionPage.sendMessage(`proxy review ${uniqueSuffix(testInfo)}`)
    await waitForCurrentSessionId(page)
    const review = await waitForPendingProxyReview(request, agent, {
      xAgent: false,
      toolkit: 'slack',
      targetPath: 'api/chat.postMessage',
    })
    await agentPage.waitForStatus('awaiting_input', 15000)

    // Start a NEW session while the review is still parked. The review is
    // agent-scoped, so the fresh session must read as waiting on the human
    // from its first moment — the waiting status derives from the open
    // request, not from which sessions happened to be active when the review
    // was raised. Assert via the sessions route (the status source for the
    // sidebar and header): the slow-work turn holds the session active for
    // ~5s, so the poll must land inside that window.
    await gotoAgentHome(page, agent)
    const session2 = await sendScenarioMessage(page, request, testInfo, 'work slowly')
    await expect
      .poll(async () => {
        const res = await request.get(`/api/agents/${agent.slug}/sessions`)
        if (!res.ok()) return undefined
        const sessions = (await res.json()) as Array<{ id: string; isAwaitingInput: boolean }>
        return sessions.find((s) => s.id === session2.id)?.isAwaitingInput
      }, { timeout: 4000 })
      .toBe(true)

    // The agent keeps reading awaiting — session 1 is still parked on the
    // review, whose card renders here too (it is agent-scoped). The composer
    // stays gated behind the card, so allow FIRST, then expect the settle.
    await agentPage.waitForStatus('awaiting_input', 15000)
    await sessionPage.waitForProxyReviewRequestById(review.id, 35000)
    await sessionPage.allowProxyReview(review.id)

    // Session 1 unwinds and the whole agent settles.
    await sessionPage.waitForInputEnabled(20000)
    await agentPage.waitForStatus('idle', 20000)
  })

  test('sidebar session shows question mark icon when awaiting input', async ({ page, request }, testInfo) => {
    const session = await sendScenarioMessage(page, request, testInfo, 'ask secret')

    await sessionPage.waitForSecretRequest('OPENAI_API_KEY')

    const agentItem = getAgentItem(page, agent)
    await expect(agentItem).toBeVisible({ timeout: 10000 })

    const agentLi = agentItem.locator('xpath=ancestor::li[1]')
    const expandChevron = agentLi.locator('button[aria-label="Expand"]').first()
    if (await expandChevron.isVisible({ timeout: 500 }).catch(() => false)) {
      await expandChevron.click()
    }

    const sessionItem = page.locator(`[data-testid="session-item-${session.id}"]`)
    await expect(sessionItem).toBeVisible({ timeout: 15000 })

    // The exact session item should contain the "needs input" indicator.
    const awaitingIndicator = sessionItem.getByRole('img', { name: 'needs input' })
    await expect(awaitingIndicator).toBeVisible({ timeout: 10000 })
  })
})
