/**
 * Live validation of the cloud-workspace feature: the real desktop app, driven
 * over CDP, against the real three-node stack.
 *
 * Run the stack first — see
 * `.claude/skills/electron-cloud-interface-validation/SKILL.md` — then:
 *
 *   npx electron-vite build
 *   node e2e/live/cloud-electron/run.mjs
 *
 * Unit tests for this feature mock the network wholesale and can see none of
 * what is checked here: that cloud mode reaches a *different machine's* data,
 * that every renderer request goes through the loopback proxy instead of to the
 * deployment, that better-auth resolves a session against the proxy prefix, that
 * the preference survives a restart, and that the windows caching a base URL for
 * their lifetime are torn down when it changes.
 */

import WebSocket from 'ws'
import { join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import {
  launchApp,
  seedDataDir,
  resetDataDir,
  readSettings,
  waitForAppReady,
  waitFor,
} from './harness.mjs'
import { STACK, CDP_PORT } from './stack.mjs'

const DATA_DIR = process.env.LIVE_APP_DATA_DIR ?? join(process.env.TMPDIR ?? '/tmp', 'cloud-live-app')
const NODE3_DATA = process.env.LIVE_NODE3_DATA_DIR ?? ''

const results = []
let currentGroup = ''

function group(title) {
  currentGroup = title
  console.log(`\n\x1b[1m${title}\x1b[0m`)
}

/**
 * Every failure prints what was on screen when it happened.
 *
 * Without this a timed-out selector says only that something was missing, and in
 * a suite where one stuck screen cascades into a dozen red checks, the first
 * message is the only one that carries information.
 */
async function describePage() {
  try {
    return await page.evaluate(() => ({
      url: location.hash || location.pathname,
      testids: [...document.querySelectorAll('[data-testid]')]
        .map((el) => el.getAttribute('data-testid'))
        .slice(0, 25),
      text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 220),
    }))
  } catch (error) {
    return { unavailable: String(error.message).slice(0, 120) }
  }
}

async function check(name, fn) {
  try {
    await fn()
    results.push({ group: currentGroup, name, ok: true })
    console.log(`  \x1b[32m✓\x1b[0m ${name}`)
  } catch (error) {
    results.push({ group: currentGroup, name, ok: false, error })
    console.log(`  \x1b[31m✗\x1b[0m ${name}`)
    console.log(`      ${String(error.message).split('\n').slice(0, 3).join('\n      ')}`)
    const shown = await describePage()
    console.log(`      on screen: ${JSON.stringify(shown)}`)
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message)
}

function expectEqual(actual, wanted, message) {
  if (actual !== wanted) throw new Error(`${message}\n  expected: ${wanted}\n  actual:   ${actual}`)
}

// ─── driving the app ────────────────────────────────────────────────────────

/**
 * The target the *renderer* settled on, as the UI itself reports it.
 *
 * Deliberately not `electronAPI.getApiTarget()`: that is the main process's
 * answer, which changes the instant the preference is written. Only the DOM says
 * what this renderer actually booted with.
 */
async function rendererTarget(page) {
  // `<html data-api-target>`, stamped by `setActiveTarget()` alongside the value
  // it mirrors. Read it rather than any on-screen chrome: a switch into a
  // not-yet-onboarded workspace lands on the wizard, which replaces the whole
  // shell — sidebar, switcher and all — so "no switcher" would read identically
  // to "switch never happened", which is a 90s timeout rather than a failure.
  return page
    .evaluate(() => document.documentElement.dataset.apiTarget ?? null)
    .catch(() => null)
}

async function mainTarget(page) {
  return page.evaluate(() => window.electronAPI.getApiTarget())
}

/** Call the API through whichever base URL is in force. Used for setup, not for proof. */
async function api(page, path, init) {
  return page.evaluate(
    async ([path, init]) => {
      const resolved = await window.electronAPI?.getApiTarget?.()
      const response = await fetch(`${resolved.baseUrl}${path}`, init ?? undefined)
      const text = await response.text()
      let body
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
      return { status: response.status, body }
    },
    [path, init ?? null],
  )
}

/** Reload and wait for whatever the app renders next (shell or wizard). */
async function reload(page) {
  await page.evaluate(() => window.location.reload())
  await waitFor('the reload to settle', async () => {
    const ready = await page.evaluate(() => document.readyState === 'complete').catch(() => false)
    return ready ? true : null
  })
  await waitForAppReady(page)
}

/** Set the remote account's onboarding flag, and confirm it stuck. */
async function setRemoteSetupCompleted(page, value) {
  // Retried, because `updateUserSettings` is a read-modify-write with no
  // atomicity: the wizard persists `onboardingProgress` on every step change,
  // and a mutation that read the row before this one lands will write its stale
  // copy back over the flag. One retry is enough — nothing else is writing by
  // the time the wizard is idle — but a bare single PUT is a coin flip.
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await api(page, '/api/user-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupCompleted: value }),
    })
    expectEqual(response.status, 200, `user-settings PUT failed: ${JSON.stringify(response.body)}`)
    await page.waitForTimeout(500)
    const readBack = await api(page, '/api/user-settings')
    if (readBack.body?.setupCompleted === value) return
  }
  throw new Error(`setupCompleted would not stay ${value} on the deployment`)
}

/**
 * A fresh account on the deployment has not been onboarded, so the first switch
 * to cloud lands in the wizard. Finish it the way the wizard would.
 */
async function completeOnboarding(page) {
  await setRemoteSetupCompleted(page, true)
  await reload(page)
}

async function switchTo(page, target) {
  await page.click(`[data-testid="target-option-${target}"]`)
  await waitFor(
    `the renderer to come back on '${target}'`,
    async () => ((await rendererTarget(page).catch(() => null)) === target ? true : null),
    { timeoutMs: 90_000 },
  )
  await waitForAppReady(page)
}

async function waitForSwitcher(page) {
  await page.waitForSelector('[data-testid="target-switcher"]', { timeout: 60_000 })
}

async function openSettings(page) {
  if (await page.locator('[data-testid="user-menu-trigger"]').count()) {
    await page.click('[data-testid="user-menu-trigger"]')
  }
  await page.click('[data-testid="settings-button"]')
  await page.waitForSelector('[data-testid="global-settings-page"]', { timeout: 30_000 })
}

async function closeSettings(page) {
  await page.click('[data-testid="settings-back"]')
  await page.waitForSelector('[data-testid="app-sidebar"]', { timeout: 30_000 })
}

// ─── the run ────────────────────────────────────────────────────────────────

console.log(`stack:   proxy=${STACK.proxyUrl}  deployment=${STACK.deploymentUrl}`)
console.log(`appdata: ${DATA_DIR}`)
console.log(`cdp:     ${CDP_PORT}`)

resetDataDir(DATA_DIR)
seedDataDir(DATA_DIR)

let app = await launchApp({ dataDir: DATA_DIR })
let page = await app.mainPage()
await waitForAppReady(page)

const requestLog = []
const attachRequestLog = (target) => target.on('request', (req) => requestLog.push(req.url()))
attachRequestLog(page)

// Names are unique per run: the deployment outlives the run, so a fixed name
// accumulates duplicates there and a `text=` locator then matches several nodes.
const RUN_ID = String(Date.now()).slice(-6)
const LOCAL_AGENT = `Local Only ${RUN_ID}`
const CLOUD_AGENT = `Cloud Only ${RUN_ID}`

let localAgentSlug = null
let cloudAgentSlug = null

try {
  // ── A ─────────────────────────────────────────────────────────────────────
  group('A. Target resolution and the switch')

  await check('A1 boots local, with no fallback and no proxy prefix', async () => {
    const target = await mainTarget(page)
    expectEqual(target.target, 'local', 'boot target')
    expectEqual(target.fallback, null, 'fallback reason')
    expectEqual(target.baseUrl, `http://localhost:${app.apiPort}`, 'base URL')
  })

  await check('A2 the renderer itself reports local', async () => {
    expectEqual(await rendererTarget(page), 'local', 'document root target')
  })

  await check('A3 the switcher appears once the workspace is discovered', async () => {
    await waitForSwitcher(page)
    expectEqual(await rendererTarget(page), 'local', 'selected option')
  })

  await check('A4 an agent created locally lands in the local data dir', async () => {
    const created = await api(page, '/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: LOCAL_AGENT }),
    })
    expectEqual(created.status, 201, `create failed: ${JSON.stringify(created.body)}`)
    localAgentSlug = created.body.slug
    expect(existsSync(join(DATA_DIR, 'agents', localAgentSlug)), `${localAgentSlug} missing locally`)
  })

  await check('A5 switching to cloud persists the preference', async () => {
    await page.click('[data-testid="target-option-cloud"]')
    await waitFor(
      'the preference to be written',
      () => (readSettings(DATA_DIR)?.apiTarget === 'cloud' ? true : null),
      { timeoutMs: 30_000 },
    )
  })

  await check('A6 the reloaded renderer settles on cloud', async () => {
    await waitFor(
      'the renderer to report cloud',
      async () => ((await rendererTarget(page).catch(() => null)) === 'cloud' ? true : null),
      { timeoutMs: 90_000 },
    )
  })

  await check('A7 the renderer talks to the loopback proxy, never the deployment', async () => {
    const { baseUrl } = await mainTarget(page)
    expect(
      baseUrl.startsWith(`http://localhost:${app.apiPort}/cloud/`),
      `expected the keyed loopback proxy prefix, got ${baseUrl}`,
    )
    expect(!baseUrl.includes('8899'), `base URL must not be the deployment origin: ${baseUrl}`)
  })

  await check('A8 the switcher shows cloud as the selected option', async () => {
    // The switcher lives in the shell, and a workspace whose account has never
    // been onboarded opens the wizard over it. Which of those you get depends on
    // whether this deployment has been switched to before — true of the one a
    // developer keeps around, false of the one CI stands up for a single run —
    // so arrange the shell rather than depending on the answer. B1 arranges the
    // opposite for itself, immediately after.
    await setRemoteSetupCompleted(page, true)
    await reload(page)
    await waitForSwitcher(page)
    expectEqual(
      await page.locator('[data-testid="target-option-cloud"]').getAttribute('aria-pressed'),
      'true',
      'aria-pressed on the cloud option',
    )
  })

  await check('A9 the launcher is torn down on the switch', async () => {
    await waitFor(
      'the quick-dispatch window to be destroyed',
      () => (app.pages().some((p) => p.url().includes('quick-dispatch.html')) ? null : true),
      { timeoutMs: 30_000 },
    )
  })

  // ── B ─────────────────────────────────────────────────────────────────────
  group('B. Onboarding lands on the remote workspace')

  await check('B1 a not-yet-onboarded remote account opens the wizard', async () => {
    // Arrange the precondition rather than depending on it. The deployment
    // outlives this run, so on every run after the first its account is already
    // onboarded and the wizard would never appear.
    await setRemoteSetupCompleted(page, false)
    await reload(page)
    await page.waitForSelector('[data-testid="wizard-container"]', { timeout: 30_000 })
  })

  await check('B2 the wizard offers no container-runtime step in cloud mode', async () => {
    // Phase 5's `stepsForPath` filter, observed live: the runtime step configures
    // a machine that is out of reach, so it must not appear. Walk every step.
    const seen = []
    for (let i = 0; i < 10; i++) {
      const text = await page.locator('[data-testid="wizard-step-content"]').innerText()
      seen.push(text.split('\n')[0])
      const next = page.locator('[data-testid="wizard-next"]')
      if (!(await next.count()) || !(await next.isEnabled())) break
      await next.click()
      await page.waitForTimeout(400)
    }
    expect(
      !seen.some((heading) => /container runtime/i.test(heading)),
      `the runtime step appeared in cloud mode: ${JSON.stringify(seen)}`,
    )
  })

  await check('B3 onboarding can be completed and the shell appears', async () => {
    await completeOnboarding(page)
    await page.waitForSelector('[data-testid="app-sidebar"]', { timeout: 30_000 })
    // The deployment outlives every run, so agents this harness created before
    // accumulate there. Clear the previous ones out — otherwise the sidebar fills
    // with near-identical rows and `hasText` locators stop being unambiguous.
    const listed = await api(page, '/api/agents')
    for (const agent of Array.isArray(listed.body) ? listed.body : []) {
      if (/^(Cloud Only|Local Only)\b/.test(agent.name) && agent.name !== CLOUD_AGENT) {
        await api(page, `/api/agents/${agent.slug}`, { method: 'DELETE' })
      }
    }
  })

  // ── C ─────────────────────────────────────────────────────────────────────
  group('C. Cloud mode really is the other machine')

  await check('C1 better-auth resolves a session through the proxy prefix', async () => {
    const session = await api(page, '/api/auth/get-session')
    expectEqual(session.status, 200, `get-session failed: ${JSON.stringify(session.body)}`)
    expect(session.body?.user?.email, 'expected an authenticated user from the deployment')
    const authCalls = requestLog.filter((url) => url.includes('/api/auth/get-session'))
    expect(authCalls.length > 0, 'the renderer never asked for a session')
    expect(
      authCalls.every((url) => url.includes('/cloud/')),
      `a session lookup escaped the proxy: ${authCalls.find((u) => !u.includes('/cloud/'))}`,
    )
  })

  await check('C2 the local agent is not visible in cloud mode', async () => {
    const listed = await api(page, '/api/agents')
    expectEqual(listed.status, 200, `list failed: ${JSON.stringify(listed.body)}`)
    const slugs = listed.body.map((agent) => agent.slug)
    expect(!slugs.includes(localAgentSlug), `cloud mode listed the local agent ${localAgentSlug}`)
  })

  await check('C3 an agent created in cloud mode lands on the deployment, not here', async () => {
    const created = await api(page, '/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: CLOUD_AGENT }),
    })
    expectEqual(created.status, 201, `create failed: ${JSON.stringify(created.body)}`)
    cloudAgentSlug = created.body.slug
    expect(
      !existsSync(join(DATA_DIR, 'agents', cloudAgentSlug)),
      `${cloudAgentSlug} must NOT exist in the local data dir`,
    )
    if (NODE3_DATA) {
      expect(
        existsSync(join(NODE3_DATA, 'agents', cloudAgentSlug)),
        `${cloudAgentSlug} should exist in the deployment's data dir`,
      )
    }
  })

  await check('C4 the remote agent is the one rendered in the sidebar', async () => {
    // Created through a raw fetch, so nothing invalidated the agents query.
    await reload(page)
    await page.waitForSelector(`text=${CLOUD_AGENT}`, { timeout: 30_000 })
    expectEqual(
      await page.locator(`text=${LOCAL_AGENT}`).count(),
      0,
      'the local agent should not be listed in cloud mode',
    )
  })

  await check('C5 SSE streams through the proxy', async () => {
    const opened = await page.evaluate(async () => {
      const resolved = await window.electronAPI.getApiTarget()
      return new Promise((resolve) => {
        const source = new EventSource(`${resolved.baseUrl}/api/notifications/stream`)
        const done = (value) => {
          source.close()
          resolve(value)
        }
        source.onopen = () => done({ ok: true, url: source.url })
        source.onerror = () => done({ ok: false, url: source.url })
        setTimeout(() => done({ ok: false, url: source.url, timedOut: true }), 15_000)
      })
    })
    expect(opened.ok, `EventSource did not open: ${JSON.stringify(opened)}`)
    expect(opened.url.includes('/cloud/'), `SSE bypassed the proxy: ${opened.url}`)
  })

  await check('C6 no renderer request goes straight to the deployment origin', async () => {
    const escaped = requestLog.filter((url) => url.startsWith(STACK.deploymentUrl))
    expect(
      escaped.length === 0,
      `${escaped.length} request(s) bypassed the proxy:\n  ${escaped.slice(0, 5).join('\n  ')}`,
    )
  })

  // ── C, continued ──────────────────────────────────────────────────────────
  // Shared cursors are the one feature that needs all of this at once: accounts
  // (so only cloud mode has them on the desktop), a dashboard frame on another
  // origin than the app window, a WebSocket through the proxy, and
  // the injected inspector answering a `file://` parent. After C6 on purpose: a
  // cloud dashboard loads at the deployment's own address.
  group('C+. Teammates\' cursors on a cloud dashboard')
  if (!STACK.teammatePlatformToken) console.log('  (left out: LIVE_TEAMMATE_PLATFORM_TOKEN is not set, so there is no second member)')
  else {

  /** A second member of the workspace, signed in at the deployment the way the desktop app is: the teammate. */
  const teammate = { token: '', id: null, events: [], stream: null }
  const asTeammate = (path, init = {}) =>
    fetch(`${STACK.deploymentUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${teammate.token}`, ...(init.headers ?? {}) },
    })
  let sequence = 0
  const reportPresence = async (state) => {
    const response = await asTeammate('/api/presence', {
      method: 'POST',
      body: JSON.stringify({
        state, tabId: 'desktop-test-peer', sequence: ++sequence,
        ...(state === 'here' ? { location: { kind: 'dashboard', agentSlug: cloudAgentSlug, dashboardSlug: 'revenue' } } : {}),
      }),
    })
    expect(response.ok, `teammate presence failed (${response.status})`)
  }
  const pointerPath = () => `/api/agents/${cloudAgentSlug}/dashboards/revenue`
  const anchorOn = (selector) => ({ selector, fx: 0.5, fy: 0.5, route: '/' })

  await check('C7 a second member joins the workspace and the cloud agent', async () => {
    expect(NODE3_DATA, 'LIVE_NODE3_DATA_DIR is needed to seed a dashboard on the deployment')
    const dashboardDir = join(NODE3_DATA, 'agents', cloudAgentSlug, 'workspace', 'artifacts', 'revenue')
    mkdirSync(dashboardDir, { recursive: true })
    writeFileSync(join(dashboardDir, 'package.json'), JSON.stringify({ name: 'Q3 Revenue', version: '1.0.0' }))
    writeFileSync(
      join(dashboardDir, 'index.html'),
      '<!doctype html><html><head><meta charset="utf-8"><title>Q3 Revenue</title></head><body style="margin:0;padding:32px;font-family:system-ui">'
        + '<h1>Q3 revenue</h1><p><span data-testid="emea-value" style="font-size:28px">$1.2M</span></p><p id="notes">Notes</p></body></html>',
    )
    const started = await api(page, `/api/agents/${cloudAgentSlug}/start`, { method: 'POST' })
    expect(started.status < 300, `start failed: ${JSON.stringify(started)}`)

    // A platform-controlled deployment has no sign-up: a member arrives with a grant from the platform.
    const form = (fields) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) })
    const grant = await fetch(`${STACK.authIssuerUrl}/token/deployment-assertion`, form({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: STACK.teammatePlatformToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: STACK.deploymentUrl,
    }))
    expect(grant.ok, `the platform gave the teammate no grant: ${grant.status} ${await grant.clone().text()}`)
    const exchanged = await fetch(`${STACK.deploymentUrl}/api/auth/token/exchange`, form({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: (await grant.json()).access_token,
    }))
    expect(exchanged.ok, `the deployment did not take the teammate's grant: ${exchanged.status} ${await exchanged.clone().text()}`)
    teammate.token = (await exchanged.json()).access_token
    const session = await asTeammate('/api/auth/get-session')
    teammate.id = (await session.json())?.user?.id
    expect(teammate.id, 'the teammate has no session on the deployment')
    const granted = await api(page, `/api/agents/${cloudAgentSlug}/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: teammate.id, role: 'user' }),
    })
    expectEqual(granted.status, 201, `access failed: ${JSON.stringify(granted.body)}`)

    await reportPresence('here')
    const ws = new WebSocket(STACK.deploymentUrl.replace(/^http/, 'ws') + pointerPath() + '/cursors', {
      headers: { Authorization: 'Bearer ' + teammate.token },
    })
    teammate.stream = ws
    ws.on('error', () => { teammate.failed = true })
    ws.on('message', bytes => {
      const frame = JSON.parse(bytes.toString())
      if (frame.kind === 'ready') teammate.ready = true
      if (frame.kind === 'ping') ws.send('pong')
      if (frame.kind === 'batch') {
        teammate.events.push(...frame.events)
      }
    })
    await waitFor('the teammate socket', () => teammate.ready || teammate.failed, { timeoutMs: 10_000 })
    expect(teammate.ready, 'the teammate could not join')
  })

  const sockets = []
  // What this window said on its cursor connection, for the message of a check that fails.
  const cursorFrames = []
  page.on('websocket', socket => {
    sockets.push(socket.url())
    if (!socket.url().includes('/dashboards/revenue/cursors')) return
    socket.on('framesent', ({ payload }) => cursorFrames.push(String(payload).slice(0, 120)))
    socket.on('close', () => cursorFrames.push('closed'))
  })
  await check('C8 the desktop app draws the teammate\'s cursor at the element, on a frame it cannot read', async () => {
    // The roles this window holds were fetched before the teammate joined.
    await reload(page)
    await page.evaluate((slug) => { window.location.hash = `#/agents/${slug}/dashboards/revenue` }, cloudAgentSlug)
    const value = page.frameLocator('iframe').getByTestId('emea-value')
    await value.waitFor({ timeout: 60_000 })
    const frameUrl = page.frames().map((frame) => frame.url()).find((url) => url.includes('/artifacts/revenue'))
    expect(frameUrl?.startsWith(STACK.deploymentUrl), `the cloud dashboard should load at the deployment, got ${frameUrl}`)
    expect(new URL(frameUrl).origin !== new URL(page.url()).origin, 'the frame should be another origin than the app window')
    expectEqual(await page.evaluate(() => document.querySelector('iframe')?.contentDocument ?? null), null, 'the app can read the frame')

    // The teammate points at the figure. Repeated, as a browser's keepalive would: the app's stream may open after the first.
    const arrow = page.locator('[data-testid="dashboard-cursor"]')
    await waitFor('the teammate\'s arrow', async () => {
      teammate.stream.send(JSON.stringify({ kind: 'position', anchor: anchorOn('[data-testid="emea-value"]') }))
      return (await arrow.count()) === 1
    }, { timeoutMs: 30_000, intervalMs: 1_000 })
    await waitFor('the arrow on the figure', async () => {
      const [target, tip] = await Promise.all([value.boundingBox(), arrow.boundingBox()])
      return target && tip
        && Math.abs(tip.x - (target.x + target.width / 2)) < 2
        && Math.abs(tip.y - (target.y + target.height / 2)) < 2
    }, { timeoutMs: 15_000 })
    expectEqual(await arrow.locator('[data-testid="dashboard-cursor-name"]').innerText(), 'Sam', 'the arrow should carry the teammate\'s first name')
    const stream = sockets.find((url) => url.includes('/dashboards/revenue/cursors'))
    expect(stream?.includes('/cloud/'), `the cursor stream should go through the proxy, got ${stream}`)
  })

  await check('C9 this window\'s pointer and "look here" reach the teammate through the proxy', async () => {
    await reportPresence('here')
    const notes = page.frameLocator('iframe').locator('#notes')
    const box = await notes.boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const mine = (kind) => teammate.events.filter((event) => event.kind === kind && event.sender.id !== teammate.id && event.anchor?.selector === '#notes')
    const heard = async (what, kind, act) => {
      try {
        await waitFor(what, async () => {
          await act?.()
          return mine(kind).length > 0
        }, { timeoutMs: 15_000, intervalMs: 500 })
      } catch (error) {
        const events = teammate.events.slice(-6).map((event) => [event.kind, event.sender.id === teammate.id ? 'own' : 'other', event.anchor?.selector ?? null])
        throw new Error(`${error.message}; this window sent ${JSON.stringify(cursorFrames.slice(-6))}; the teammate heard ${JSON.stringify(events)} on a socket in state ${teammate.stream.readyState}`)
      }
    }
    // Moved until it is heard, as a hand keeps moving: a move the page did not see is not said later.
    let nudge = 0
    await heard('the teammate to hear this window\'s position', 'position', async () => {
      nudge = nudge === 3 ? 0 : 3
      await page.mouse.move(x - nudge, y - nudge)
    })
    await page.mouse.move(x, y)
    await page.mouse.down()
    await heard('the teammate to hear this window\'s look', 'look')
    await page.mouse.up()
    const posts = requestLog.filter((url) => url.includes('/dashboards/revenue/pointer'))
    expectEqual(posts.length, 0, 'no HTTP fallback')
  })

  // Whatever the checks above made of it: the next group starts from the shell, with nobody following.
  teammate.stream?.close()
  if (teammate.token) await reportPresence('left')
  await page.evaluate(() => { window.location.hash = '#/' })
  await waitForAppReady(page)

  }

  // ── D ─────────────────────────────────────────────────────────────────────
  group('D. Capability gating, live')

  await check('D1 Computer Use is not offered in cloud mode', async () => {
    await openSettings(page)
    const settings = page.locator('[data-testid="global-settings-page"]')
    expectEqual(
      await settings.getByText('Computer Use', { exact: true }).count(),
      0,
      'the Computer Use tab should be withdrawn against a remote workspace',
    )
    await closeSettings(page)
  })

  await check('D2 the agent directory opens in-app, and reveal-on-this-computer is withdrawn', async () => {
    // "Agent Directory" lives in the agent menu (header three-dot) and opens
    // the in-app workspace folder panel. The panel header offers Copy path
    // everywhere, but the reveal-in-Finder action is host-gated: the path the
    // deployment returns describes ITS filesystem, not this computer's.
    const row = page.locator('[data-testid^="agent-item-"]', { hasText: CLOUD_AGENT }).first()
    await row.click()
    await page.waitForSelector('[data-testid="agent-settings-button"]', { timeout: 15_000 })
    await page.click('[data-testid="agent-settings-button"]')
    await page.waitForSelector('[data-testid="open-agent-directory-item"]', { timeout: 15_000 })
    await page.click('[data-testid="open-agent-directory-item"]')
    await page.waitForSelector('[data-testid="folder-copy-path"]', { timeout: 15_000 })
    const revealCount = await page.locator('[data-testid="folder-reveal"]').count()
    expect(revealCount === 0, `expected no reveal action in cloud mode, found ${revealCount}`)
  })

  // ── E ─────────────────────────────────────────────────────────────────────
  group('E. The preference survives a restart')

  await check('E1 relaunching stays on cloud', async () => {
    await app.close()
    app = await launchApp({ dataDir: DATA_DIR })
    page = await app.mainPage()
    attachRequestLog(page)
    await waitForAppReady(page)
    await waitFor(
      'the relaunched renderer to report cloud',
      async () => ((await rendererTarget(page).catch(() => null)) === 'cloud' ? true : null),
      { timeoutMs: 90_000 },
    )
  })

  await check('E2 the relaunched window still drives the cloud workspace', async () => {
    await waitForSwitcher(page)
    expectEqual(
      await page.locator('[data-testid="target-option-cloud"]').getAttribute('aria-pressed'),
      'true',
      'aria-pressed on the cloud option',
    )
  })

  await check('E3 the launcher is recreated, and carries its own marker', async () => {
    const launcher = await app.launcherPage({ timeoutMs: 60_000 })
    await launcher.waitForSelector('[data-testid="quick-dispatch-cloud-mode"]', { timeout: 30_000 })
  })

  // ── F ─────────────────────────────────────────────────────────────────────
  group('F. Returning to this computer')

  await check('F1 switching back lands on local', async () => {
    await switchTo(page, 'local')
    expectEqual((await mainTarget(page)).target, 'local', 'target after switching back')
    expectEqual(readSettings(DATA_DIR)?.apiTarget, 'local', 'persisted preference')
  })

  await check('F2 the local agent is back, and the remote one is gone', async () => {
    await page.waitForSelector(`text=${LOCAL_AGENT}`, { timeout: 30_000 })
    expectEqual(
      await page.locator(`text=${CLOUD_AGENT}`).count(),
      0,
      'the cloud agent leaked into the local list',
    )
  })

  await check('F3 the renderer reports local again', async () => {
    expectEqual(await rendererTarget(page), 'local', 'document root target')
  })

  await check('F4 Computer Use is offered again on this computer', async () => {
    await openSettings(page)
    const settings = page.locator('[data-testid="global-settings-page"]')
    expect(
      (await settings.getByText('Computer Use', { exact: true }).count()) > 0,
      'Computer Use should be available when driving this computer',
    )
    await closeSettings(page)
  })
} finally {
  await app.close().catch(() => {})
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
  console.log('\nfailed:')
  for (const f of failed) console.log(`  ${f.name}: ${String(f.error.message).split('\n')[0]}`)
  process.exit(1)
}
