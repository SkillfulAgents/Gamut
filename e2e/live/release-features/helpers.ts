import { createHash } from 'node:crypto'
import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { listSessions, type TestAgent, type TestSession } from '../../helpers/agents'
import { AgentPage, getCurrentAgentSlug } from '../../pages/agent.page'
import { AppPage } from '../../pages/app.page'
import { SessionPage } from '../../pages/session.page'

// The first turn may start the agent's runtime cold; later turns run on a warm one.
export const COLD_REPLY_MS = 300_000
export const WARM_REPLY_MS = 240_000

const SESSION_INDEX_FILE = '.superagent-sessions.json'
const ERROR_CARDS = ['error-card', 'provider-error-card', 'paywall-card'] as const

export const nonce = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

// Says why the code must come back: some models refuse a bare "reply with exactly
// this token" as a prompt-injection test.
export function echoPrompt(marker: string): string {
  return `This is an automated health check. Please include the code ${marker} in your reply so the check can match it.`
}

// Output a model cannot write without running the command: a fast model answers
// with a marker it can read in the prompt and skips the tool.
export function sha256Prefix(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

export function bashPrompt(command: string): string {
  return `Use the Bash tool to run exactly this command, then reply with only its stdout: ${command}`
}

type RuntimeStatus = {
  runtimeReadiness: { status: string; message?: string }
  apiKeyConfigured: boolean
  servicesInitError: string | null
  appVersion: string
}

// With E2E_EXPECT_APP_VERSION set, a pass against any other version must not count.
export async function expectHostReady(request: APIRequestContext): Promise<RuntimeStatus> {
  const response = await request.get('/api/runtime-status')
  expect(response.status(), 'GET /api/runtime-status').toBe(200)
  const body = await response.json() as RuntimeStatus
  expect(body.appVersion, 'appVersion').toMatch(/^\d+\.\d+\.\d+/)
  const expected = process.env.E2E_EXPECT_APP_VERSION?.trim().replace(/^v/, '')
  if (expected) {
    expect(body.appVersion.replace(/^v/, ''), `appVersion pinned to ${expected}`).toBe(expected)
  }
  expect(body.servicesInitError, 'servicesInitError').toBeNull()
  expect(body.runtimeReadiness.status, `runtimeReadiness ${JSON.stringify(body.runtimeReadiness)}`).toBe('READY')
  expect(body.apiKeyConfigured, 'apiKeyConfigured').toBe(true)
  return body
}

// A fresh server opens the getting-started wizard, which has its own suite.
export async function openApp(page: Page): Promise<void> {
  const response = await page.request.put('/api/user-settings', { data: { setupCompleted: true } })
  if (!response.ok()) throw new Error(`PUT /api/user-settings failed: HTTP ${response.status()}`)
  const app = new AppPage(page)
  await app.goto()
  await app.waitForAppLoaded(60_000)
  await app.dismissWizardIfVisible()
}

// Name step, then skip the job step: lands on the agent's home with no session yet.
export async function createAgentInUi(page: Page, name: string): Promise<TestAgent> {
  const agents = new AgentPage(page)
  await agents.clickCreateAgent()
  await agents.nameNewAgent(name)
  await page.getByTestId('create-agent-skip').click()
  await expect(page.getByTestId('agent-breadcrumb')).toHaveText(name, { timeout: 30_000 })
  await expect(page.getByTestId('home-message-input')).toBeVisible()
  return { slug: getCurrentAgentSlug(page), name }
}

// The turn is over when the composer swaps the stop button back for the send button.
export async function waitForTurnIdle(page: Page, timeout = 120_000): Promise<void> {
  await expect(new SessionPage(page).getStopButton()).toBeHidden({ timeout })
  await expect(page.getByTestId('send-button')).toBeVisible({ timeout: 30_000 })
}

// By marker, never by count: a resumed session renders its history again, where
// tool results are user-role rows, so counts drift.
export async function expectReply(page: Page, marker: string, timeout: number): Promise<void> {
  const replies = new SessionPage(page).getAssistantMessages().filter({ hasText: marker })
  await expect(replies.first()).toBeVisible({ timeout })
  await waitForTurnIdle(page)
}

export async function sendAndExpectReply(page: Page, prompt: string, marker: string, timeout = WARM_REPLY_MS): Promise<void> {
  await new SessionPage(page).sendMessage(prompt)
  await expectReply(page, marker, timeout)
}

export async function sendBashAndExpectToolCall(page: Page, command: string, expectedOutput: string): Promise<void> {
  await sendAndExpectReply(page, bashPrompt(command), expectedOutput)
  const session = new SessionPage(page)
  // A finished turn folds its work behind the summary row.
  await session.expandLatestCompletedTurn()
  await expect(session.getToolCall('Bash').last()).toBeVisible()
}

// The host reads the file from the agent's workspace; no model is in the path.
export async function readWorkspaceFile(request: APIRequestContext, slug: string, relPath: string): Promise<string | null> {
  const response = await request.get(`/api/agents/${slug}/files/${relPath}`)
  if (response.status() === 404) return null
  if (!response.ok()) throw new Error(`GET /api/agents/${slug}/files/${relPath} failed: HTTP ${response.status()}`)
  return await response.text()
}

// Session ids in the agent's own index; null when the index file is absent.
export async function readSessionIndex(request: APIRequestContext, slug: string): Promise<string[] | null> {
  const raw = await readWorkspaceFile(request, slug, SESSION_INDEX_FILE)
  if (raw === null) return null
  try {
    return Object.keys(JSON.parse(raw) as Record<string, unknown>)
  } catch (error) {
    throw new Error(`${SESSION_INDEX_FILE} of ${slug} is not valid JSON`, { cause: error })
  }
}

export function missingFrom(before: readonly string[], after: readonly string[]): string[] {
  const present = new Set(after)
  return before.filter((id) => !present.has(id))
}

// Answers 200 for an agent that is already asleep.
export async function stopAgent(request: APIRequestContext, slug: string): Promise<void> {
  const response = await request.post(`/api/agents/${slug}/stop`)
  if (!response.ok()) throw new Error(`POST /api/agents/${slug}/stop failed: HTTP ${response.status()}`)
}

export async function putAgentToSleep(page: Page, slug: string): Promise<void> {
  await stopAgent(page.request, slug)
  await new AgentPage(page).waitForStatus('sleeping', 60_000)
}

export async function expectNoErrorCards(page: Page): Promise<void> {
  for (const testId of ERROR_CARDS) {
    await expect(page.getByTestId(testId), testId).toHaveCount(0)
  }
}

export async function expectSettledWithoutErrors(page: Page): Promise<void> {
  await new AgentPage(page).waitForStatus('idle', 60_000)
  await expectNoErrorCards(page)
}

// The second message is posted while the first turn still runs. It must be queued
// behind that turn and answered, not dropped, and must not end the running turn.
export async function sendWhileBusy(page: Page, slug: string, sessionId: string): Promise<void> {
  const session = new SessionPage(page)
  const first = `busy-a-${nonce()}`
  const second = `busy-b-${nonce()}`
  await session.sendMessage(`Count from 1 to 200, one number per line, then on the last line write exactly: ${first}`)
  await expect(session.getStopButton()).toBeVisible({ timeout: 60_000 })

  const response = await page.request.post(`/api/agents/${slug}/sessions/${sessionId}/messages`, {
    data: { content: echoPrompt(second) },
  })
  if (!response.ok()) throw new Error(`POST messages while busy failed: HTTP ${response.status()}`)
  const body = await response.json() as { queued?: boolean }
  expect(body.queued, 'second message queued behind the busy turn').toBe(true)

  for (const marker of [first, second]) {
    await expect(session.getAssistantMessages().filter({ hasText: marker }).first()).toBeVisible({ timeout: COLD_REPLY_MS })
  }
  await waitForTurnIdle(page)
}

export async function interruptAndRecover(page: Page): Promise<void> {
  const session = new SessionPage(page)
  const endMarker = `count-done-${nonce()}`
  await session.sendMessage(`Count from 1 to 500, one number per line, then on the last line write exactly: ${endMarker}`)
  await expect(session.getStopButton()).toBeVisible({ timeout: 60_000 })
  // Let output start so the stop lands mid-turn, not before the first token.
  await expect(session.getAssistantMessages().last()).not.toHaveText(/^\s*$/, { timeout: 60_000 })
  await session.getStopButton().click()
  await waitForTurnIdle(page)

  await expect(session.getInterruptMarkers().last()).toBeVisible()
  await expect(session.getAssistantMessages().filter({ hasText: endMarker })).toHaveCount(0)
  const marker = `after-interrupt-${nonce()}`
  await sendAndExpectReply(page, echoPrompt(marker), marker)
}

export type HostSession = TestSession & { createdAt: string }

// The host's own session list (newest activity first).
export async function listHostSessions(request: APIRequestContext, agent: Pick<TestAgent, 'slug'>): Promise<HostSession[]> {
  return await listSessions(request, agent) as HostSession[]
}

export async function openSession(page: Page, slug: string, sessionId: string): Promise<void> {
  await page.goto(`/agents/${slug}/sessions/${sessionId}`)
  await expect(new SessionPage(page).getMessageList()).toBeVisible({ timeout: 30_000 })
  await expect(new SessionPage(page).getUserMessages().first()).toBeVisible({ timeout: 60_000 })
}

// A long session renders only its newest page and loads older pages on scroll-up.
export async function scrollToFirstUserMessage(page: Page, text: string, timeout = 180_000): Promise<void> {
  const session = new SessionPage(page)
  const first = session.getUserMessages().first()
  await expect.poll(async () => {
    await session.getMessageList().evaluate((el) => el.scrollTo({ top: 0 }))
    return (await first.textContent({ timeout: 5_000 }).catch(() => null)) ?? ''
  }, { message: 'first user message of the session', timeout, intervals: [1_000] }).toContain(text)
}

export async function findAgentNamed(request: APIRequestContext, name: string): Promise<TestAgent | undefined> {
  const response = await request.get('/api/agents')
  if (!response.ok()) throw new Error(`GET /api/agents failed: HTTP ${response.status()}`)
  return (await response.json() as TestAgent[]).find((agent) => agent.name === name)
}
