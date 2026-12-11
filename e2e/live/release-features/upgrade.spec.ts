import { expect, test, type APIRequestContext } from '@playwright/test'
import { createAgent, gotoAgentHome, type TestAgent } from '../../helpers/agents'
import {
  COLD_REPLY_MS,
  echoPrompt,
  expectHostReady,
  expectNoErrorCards,
  expectSettledWithoutErrors,
  findAgentNamed,
  listHostSessions,
  missingFrom,
  nonce,
  openApp,
  openSession,
  readSessionIndex,
  scrollToFirstUserMessage,
  sendAndExpectReply,
  stopAgent,
  waitForTurnIdle,
} from './helpers'
import { SessionPage } from '../../pages/session.page'

// One agent on the host is never deleted. Every run adds a session under the
// version being checked and leaves a snapshot (version and session ids) in the
// agent's description, so the next run can prove that sessions created under an
// OLDER version are still indexed and resumable. A fresh agent cannot show this
// class of bug: its workspace has no history to lose.
const FIXTURE_AGENT_NAME = process.env.E2E_LEGACY_AGENT_NAME?.trim() || 'Canary Legacy (do not delete)'
// A missing fixture is itself a failure (someone deleted it, or the run points at
// the wrong host). Creating it is a deliberate, one-time step.
const ALLOW_BOOTSTRAP = process.env.E2E_ALLOW_LEGACY_BOOTSTRAP === '1'
// The fixture's first session starts with this prompt, so its first user message is known.
const BOOTSTRAP_PROMPT = 'Reply with the single word pong and nothing else.'
// Earlier runs wrote this prefix; changing it loses one run's cross-version check.
const SNAPSHOT_PREFIX = 'canary-snapshot:'

type Snapshot = { appVersion: string; at: string; sessionIds: string[] }

function parseSnapshot(description: string | null | undefined): Snapshot | null {
  if (!description?.startsWith(SNAPSHOT_PREFIX)) return null
  try {
    const parsed = JSON.parse(description.slice(SNAPSHOT_PREFIX.length)) as Snapshot
    return Array.isArray(parsed.sessionIds) && typeof parsed.appVersion === 'string' ? parsed : null
  } catch {
    return null
  }
}

async function readSnapshot(request: APIRequestContext, slug: string): Promise<Snapshot | null> {
  const response = await request.get(`/api/agents/${slug}`)
  if (!response.ok()) throw new Error(`GET /api/agents/${slug} failed: HTTP ${response.status()}`)
  return parseSnapshot((await response.json() as { description?: string | null }).description)
}

async function writeSnapshot(request: APIRequestContext, slug: string, snapshot: Snapshot): Promise<void> {
  const response = await request.put(`/api/agents/${slug}`, {
    data: { description: `${SNAPSHOT_PREFIX}${JSON.stringify(snapshot)}` },
  })
  if (!response.ok()) throw new Error(`PUT /api/agents/${slug} (snapshot) failed: HTTP ${response.status()}`)
}

test.describe('release features: upgrade', () => {
  test('sessions created under earlier versions survive a cold start on this version', async ({ page }, testInfo) => {
    let agent: TestAgent = { slug: '', name: FIXTURE_AGENT_NAME }
    let appVersion = ''

    await test.step('open the app; the host is ready', async () => {
      await openApp(page)
      appVersion = (await expectHostReady(page.request)).appVersion
    })

    const bootstrapped = await test.step('find the fixture agent', async () => {
      const existing = await findAgentNamed(page.request, FIXTURE_AGENT_NAME)
      if (existing) {
        agent = existing
        return false
      }
      if (!ALLOW_BOOTSTRAP) {
        throw new Error(
          `fixture agent "${FIXTURE_AGENT_NAME}" not found on ${process.env.E2E_BASE_URL}. ` +
            'It must never be deleted; create it deliberately with E2E_ALLOW_LEGACY_BOOTSTRAP=1.',
        )
      }
      agent = await createAgent(page.request, FIXTURE_AGENT_NAME)
      await gotoAgentHome(page, agent)
      await new SessionPage(page).sendMessage(BOOTSTRAP_PROMPT)
      await expect(new SessionPage(page).getAssistantMessages().first()).toBeVisible({ timeout: COLD_REPLY_MS })
      await waitForTurnIdle(page)
      return true
    })
    testInfo.annotations.push({ type: 'fixture-agent', description: `${agent.slug}${bootstrapped ? ' (created)' : ''}` })

    if (bootstrapped) {
      await test.step('seed the first snapshot', async () => {
        await stopAgent(page.request, agent.slug)
        const ids = (await readSessionIndex(page.request, agent.slug)) ?? []
        await writeSnapshot(page.request, agent.slug, { appVersion, at: new Date().toISOString(), sessionIds: ids })
      })
      return
    }

    const before = await test.step('read the previous run’s snapshot and the current state (agent asleep)', async () => {
      await stopAgent(page.request, agent.slug)
      const snapshot = await readSnapshot(page.request, agent.slug)
      const host = await listHostSessions(page.request, agent)
      const indexed = await readSessionIndex(page.request, agent.slug)
      expect(host.length, 'fixture agent has history').toBeGreaterThan(0)
      expect(indexed, 'session index exists').not.toBeNull()
      testInfo.annotations.push({
        type: 'sessions-before',
        description: `host=${host.length} index=${indexed!.length} snapshot=${snapshot ? `${snapshot.sessionIds.length}@${snapshot.appVersion}` : 'none'}`,
      })
      if (snapshot) {
        // Sessions indexed under the previous version must still be indexed now,
        // before this version's runtime has touched the workspace.
        const lost = missingFrom(snapshot.sessionIds, indexed!)
        expect(lost, `sessions indexed under ${snapshot.appVersion} missing before the start`).toEqual([])
        testInfo.annotations.push({
          type: 'cross-version',
          description: `${snapshot.appVersion} -> ${appVersion}${snapshot.appVersion === appVersion ? ' (same version: no upgrade evidence this run)' : ''}`,
        })
      }
      return { host, indexed: indexed! }
    })

    // The host lists sessions by last activity, and the previous run resumed the
    // first session last, so pick the oldest by creation time.
    const oldest = [...before.host].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]
    testInfo.annotations.push({ type: 'oldest-session', description: `${oldest.id} created ${oldest.createdAt}` })

    await test.step('the oldest session’s history renders while the agent sleeps', async () => {
      await openSession(page, agent.slug, oldest.id)
      // Every run adds a resume turn to this session, so its first message is pages back.
      await scrollToFirstUserMessage(page, BOOTSTRAP_PROMPT)
      await expectNoErrorCards(page)
    })

    await test.step('a NEW session first: cold start and first index save on this version', async () => {
      // The order that destroys data when the index was read wrong at start:
      // the first save rewrites the whole file from memory.
      await gotoAgentHome(page, agent)
      const marker = `legacy-new-${nonce()}`
      await sendAndExpectReply(page, echoPrompt(marker), marker, COLD_REPLY_MS)
      await expectNoErrorCards(page)
    })

    const afterSave = await test.step('every previously indexed session is still indexed after the save', async () => {
      const indexed = await readSessionIndex(page.request, agent.slug)
      expect(indexed, 'session index after the save').not.toBeNull()
      const lost = missingFrom(before.indexed, indexed!)
      testInfo.annotations.push({ type: 'sessions-after-save', description: `index=${indexed!.length} lost=${lost.length}` })
      expect(lost, 'sessions dropped from the index by this version’s first save').toEqual([])
      expect(indexed!.length, 'index grew by the new session').toBeGreaterThanOrEqual(before.indexed.length + 1)
      expect(indexed!.length, 'index lists every host session').toBeGreaterThanOrEqual(before.host.length + 1)
      return indexed!
    })

    await test.step('the OLDEST session still resumes on the warm agent', async () => {
      await openSession(page, agent.slug, oldest.id)
      const marker = `legacy-resume-${nonce()}`
      await sendAndExpectReply(page, echoPrompt(marker), marker)
      await expectSettledWithoutErrors(page)
    })

    await test.step('write this run’s snapshot and leave the agent asleep for the next version', async () => {
      await writeSnapshot(page.request, agent.slug, { appVersion, at: new Date().toISOString(), sessionIds: afterSave })
      await stopAgent(page.request, agent.slug)
    })
  })
})
