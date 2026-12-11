import { expect, test } from '@playwright/test'
import { deleteAgentViaApi, waitForCurrentSessionId, type TestAgent } from '../../helpers/agents'
import {
  COLD_REPLY_MS,
  createAgentInUi,
  echoPrompt,
  expectHostReady,
  expectSettledWithoutErrors,
  interruptAndRecover,
  listHostSessions,
  nonce,
  openApp,
  putAgentToSleep,
  readSessionIndex,
  readWorkspaceFile,
  sendAndExpectReply,
  sendBashAndExpectToolCall,
  sha256Prefix,
  sendWhileBusy,
} from './helpers'

test.describe('release features: chat', () => {
  let agent: TestAgent | undefined

  test.afterEach(async ({ page }) => {
    if (agent) await deleteAgentViaApi(page.request, agent)
    agent = undefined
  })

  test('create an agent, chat, run Bash, sleep, then resume the same session', async ({ page }, testInfo) => {
    const persistFile = `.release-persist-${nonce()}`
    const persistMarker = `persist-${nonce()}`
    let created: TestAgent = { slug: '', name: '' }
    let sessionId = ''

    await test.step('open the app; the host is ready', async () => {
      await openApp(page)
      const status = await expectHostReady(page.request)
      testInfo.annotations.push({ type: 'appVersion', description: status.appVersion })
    })

    await test.step('create an agent and get a reply', async () => {
      created = await createAgentInUi(page, `Release Check ${nonce()}`)
      agent = created
      const marker = `hello-${nonce()}`
      await sendAndExpectReply(page, echoPrompt(marker), marker, COLD_REPLY_MS)
      sessionId = (await waitForCurrentSessionId(page)).id
    })

    await test.step('a follow-up turn runs Bash in the workspace', async () => {
      const marker = `bash-${nonce()}`
      await sendBashAndExpectToolCall(page, `printf '%s' ${marker} | sha256sum | cut -c1-16`, sha256Prefix(marker))
    })

    await test.step('a file the agent writes is readable through the files API', async () => {
      await sendBashAndExpectToolCall(page, `printf '%s' ${persistMarker} > ${persistFile} && sha256sum ${persistFile} | cut -c1-16`, sha256Prefix(persistMarker))
      await expect
        .poll(() => readWorkspaceFile(page.request, created.slug, persistFile), { timeout: 30_000 })
        .toBe(persistMarker)
    })

    await test.step('a message sent while the turn is busy is queued and answered', async () => {
      await sendWhileBusy(page, created.slug, sessionId)
    })

    await test.step('interrupting a turn leaves the session usable', async () => {
      await interruptAndRecover(page)
    })

    await test.step('the agent settles idle with no error cards', async () => {
      await expectSettledWithoutErrors(page)
    })

    await test.step('put the agent to sleep, then resume the same session', async () => {
      await putAgentToSleep(page, created.slug)
      const marker = `resume-${nonce()}`
      await sendAndExpectReply(page, echoPrompt(marker), marker, COLD_REPLY_MS)
      await expectSettledWithoutErrors(page)
    })

    await test.step('the workspace file and the session index survived the sleep', async () => {
      expect(await readWorkspaceFile(page.request, created.slug, persistFile), persistFile).toBe(persistMarker)
      // An agent that starts before its workspace is in place rewrites its index with 0 or 1 entries.
      const hostSessions = await listHostSessions(page.request, created)
      const indexed = await readSessionIndex(page.request, created.slug)
      testInfo.annotations.push({ type: 'sessions', description: `host=${hostSessions.length} index=${indexed?.length ?? 'none'}` })
      expect(indexed, 'session index').not.toBeNull()
      expect(indexed!.length, 'session index lists every host session').toBeGreaterThanOrEqual(hostSessions.length)
    })
  })
})
