#!/usr/bin/env node
/**
 * Live probe: the local webhook relay, end to end through the public internet.
 *
 * The relay is switched to "this host" through Settings' own API, then every
 * webhook is posted to the PUBLIC URL (a Cloudflare quick tunnel to the
 * relay's listener), so it crosses Cloudflare's edge before it reaches the
 * host. A mock agent calls the real host tools (`run host tool …`, the mock
 * container's scenario) to mint endpoints, and the assertions read the API the
 * app's own UI reads. It covers signatures (GitHub, Slack), CEL filters,
 * registration handshakes, the body cap, the rate limit, pause and resume,
 * Teams tokens against Microsoft's live signing keys, switching the relay off
 * and back on, and the public URL check.
 *
 * Run (no auth mode, mock containers):
 *
 *   docker run --rm cloudflare/cloudflared:latest tunnel --no-autoupdate --url http://host.docker.internal:47898
 *   SUPERAGENT_DATA_DIR=/tmp/relay-probe E2E_MOCK=true PORT=47897 npm run dev:web
 *   node e2e/live/local-webhook-relay/run.mjs http://localhost:47897 https://<name>.trycloudflare.com /tmp/relay-probe
 *
 * The data dir is the app's: the probe seeds one Teams endpoint record into its
 * database (`sqlite3` on the PATH), since Teams setup itself needs a real bot.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const [APP = 'http://localhost:47897', PUBLIC_ARG, DATA_DIR] = process.argv.slice(2)
if (!PUBLIC_ARG || !DATA_DIR) {
  console.error('usage: run.mjs <app url> <public url of the tunnel> <app data dir>')
  process.exit(2)
}
const PUBLIC = PUBLIC_ARG.replace(/\/+$/, '')
const LISTENER = { host: '127.0.0.1', port: 47898 }
const results = []
let failures = 0

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(method, route, body) {
  const response = await fetch(`${APP}${route}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  if (!response.ok) throw new Error(`${method} ${route} → ${response.status}: ${text.slice(0, 300)}`)
  return json
}

async function poll(what, read, until, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (until(last)) return last
    await sleep(500)
  }
  throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(last)?.slice(0, 300)}`)
}

async function hostTool(slug, name, input) {
  const session = await api('POST', `/api/agents/${slug}/sessions`, { message: `run host tool ${name} ${JSON.stringify(input)}` })
  return session.id
}

async function send(url, { method = 'POST', body = '', headers = {} } = {}) {
  const response = await fetch(url, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body })
  return { status: response.status, type: response.headers.get('content-type'), nosniff: response.headers.get('x-content-type-options'), text: await response.text() }
}

const githubSig = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
const githubHeaders = (secret, body, event = 'push') => ({
  'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': randomUUID(), 'x-hub-signature-256': githubSig(secret, body),
})
const githubProfile = (secret) => ({ algorithm: 'hmac-sha256', encoding: 'hex', header: 'x-hub-signature-256', prefix: 'sha256=', template: '{body}', secret })
const triggerSessions = (triggerId) => api('GET', `/api/webhook-triggers/${triggerId}/sessions`)
const customTriggers = async (slug) => (await api('GET', `/api/agents/${slug}/webhook-triggers`)).filter((t) => t.kind === 'custom')

async function main() {
  console.log(`App ${APP}\nPublic URL ${PUBLIC}\n`)

  // ── Settings → Webhook Relay: switch to this host, then check the URL ─────
  const switched = await api('PUT', '/api/webhook-relay/settings', { provider: 'local', publicUrl: PUBLIC, port: LISTENER.port, host: LISTENER.host })
  check('Settings switch the running relay to this host, with no restart',
    switched.status.kind === 'local' && switched.status.available && switched.source === 'settings' && switched.listener.address?.port === LISTENER.port,
    JSON.stringify(switched.status))
  const urlTest = await api('POST', '/api/webhook-relay/test')
  check('the public URL check passes through the tunnel', urlTest.ok === true, JSON.stringify(urlTest))
  const health = await send(`${PUBLIC}/healthz`, { method: 'GET' })
  check('listener health check answers through the public tunnel', health.status === 200 && health.text.includes('gamut-webhook-relay'))

  const agent = await api('POST', '/api/agents', { name: `Relay probe ${Date.now().toString(36)}` })
  console.log(`Agent ${agent.slug}`)

  // ── An agent mints a verified, filtered endpoint (create_webhook_endpoint) ──
  const SECRET_1 = 'probe-github-secret-one'
  await hostTool(agent.slug, 'create_webhook_endpoint', {
    name: 'GitHub pushes (probe)',
    prompt: 'Summarize this GitHub push for the team.',
    verification: githubProfile(SECRET_1),
    filter_exp: 'headers["x-github-event"] == "push" && body.ref == "refs/heads/main"',
  })
  const [trigger] = await poll('the custom trigger', () => customTriggers(agent.slug), (list) => list.length === 1)
  const hookUrl = JSON.parse(trigger.triggerConfig).url
  check('endpoint URL is the public URL + /hooks/<whep id>', hookUrl.startsWith(`${PUBLIC}/hooks/whep_`) && hookUrl.endsWith(trigger.composioTriggerId), hookUrl)

  // ── Signed delivery through the internet → trigger fires a session ─────────
  const mainPush = JSON.stringify({ ref: 'refs/heads/main', head_commit: { message: 'Ship the local relay' }, pusher: { name: 'probe' } })
  const ok = await send(hookUrl, { body: mainPush, headers: githubHeaders(SECRET_1, mainPush) })
  check('signed push to main is accepted (200 {"ok":true})', ok.status === 200 && ok.text === '{"ok":true}', `${ok.status} ${ok.text}`)
  const sessions = await poll('a trigger session', () => triggerSessions(trigger.id), (list) => list.length === 1)
  const messages = await poll('the trigger session transcript', () => api('GET', `/api/agents/${agent.slug}/sessions/${sessions[0].id}/messages`),
    (list) => JSON.stringify(list).includes('Ship the local relay'))
  const prompt = messages[0]?.content?.text ?? ''
  check('the trigger started an agent session carrying the verified payload',
    prompt.includes('Signature verified: YES') && prompt.includes(hookUrl) && prompt.includes('"outcome": "passed"'), `session ${sessions[0].id}`)

  // ── Filter: a dev push and a non-push event are logged, never delivered ───
  const devPush = JSON.stringify({ ref: 'refs/heads/dev' })
  const dev = await send(hookUrl, { body: devPush, headers: githubHeaders(SECRET_1, devPush) })
  const ping = JSON.stringify({ zen: 'Design for failure.', ref: 'refs/heads/main' })
  const pingRes = await send(hookUrl, { body: ping, headers: githubHeaders(SECRET_1, ping, 'ping') })
  await sleep(3000)
  check('filtered deliveries are acknowledged (200) but start no session',
    dev.status === 200 && pingRes.status === 200 && (await triggerSessions(trigger.id)).length === 1, `${dev.status}/${pingRes.status}`)

  // ── Signature checks ───────────────────────────────────────────────────────
  const tampered = await send(hookUrl, { body: mainPush.replace('main', 'mein'), headers: githubHeaders(SECRET_1, mainPush) })
  check('tampered body → 401', tampered.status === 401, tampered.text)
  const unsigned = await send(hookUrl, { body: mainPush, headers: { 'content-type': 'application/json', 'x-github-event': 'push' } })
  check('missing signature → 401', unsigned.status === 401)
  const wrongSecret = await send(hookUrl, { body: mainPush, headers: githubHeaders('not-the-secret', mainPush) })
  check('signature with the wrong secret → 401', wrongSecret.status === 401)
  const upper = await send(hookUrl, { body: mainPush, headers: { ...githubHeaders(SECRET_1, mainPush), 'x-hub-signature-256': githubSig(SECRET_1, mainPush).toUpperCase().replace('SHA256=', 'sha256=') } })
  check('uppercase hex signature still verifies', upper.status === 200)
  await poll('the uppercase-hex delivery session', () => triggerSessions(trigger.id), (list) => list.length === 2)

  // ── Rotating the secret (update_webhook_endpoint) ─────────────────────────
  const SECRET_2 = 'probe-github-secret-two'
  await hostTool(agent.slug, 'update_webhook_endpoint', { trigger_id: trigger.id, verification: githubProfile(SECRET_2) })
  const rotated = await poll('the rotated secret', async () => (await send(hookUrl, { body: mainPush, headers: githubHeaders(SECRET_2, mainPush) })).status, (s) => s === 200, 20_000)
  check('after update_webhook_endpoint the new secret verifies', rotated === 200)
  const old = await send(hookUrl, { body: mainPush, headers: githubHeaders(SECRET_1, mainPush) })
  check('and the old secret is refused', old.status === 401)

  // ── Pause: deliveries are acknowledged and discarded; resume fires again ──
  await api('POST', `/api/webhook-triggers/${trigger.id}/pause`)
  const before = (await triggerSessions(trigger.id)).length
  const paused = await send(hookUrl, { body: mainPush, headers: githubHeaders(SECRET_2, mainPush) })
  await sleep(3000)
  check('a paused trigger acknowledges deliveries but starts nothing', paused.status === 200 && (await triggerSessions(trigger.id)).length === before)
  await api('POST', `/api/webhook-triggers/${trigger.id}/resume`)
  await send(hookUrl, { body: mainPush, headers: githubHeaders(SECRET_2, mainPush) })
  await poll('a session after resume', () => triggerSessions(trigger.id), (list) => list.length === before + 1)
  check('after resume a delivery starts a session again', true)

  // ── Body cap through the tunnel ───────────────────────────────────────────
  const big = await send(hookUrl, { body: 'x'.repeat(1_000_001), headers: { 'content-type': 'text/plain' } })
  check('a body over 1,000,000 bytes → 413', big.status === 413, String(big.status))

  // ── Slack: signing (v0) and the URL check handshake ───────────────────────
  const SLACK_SECRET = '8f742231b10e8888abcd99yyyzzz85a5'
  await hostTool(agent.slug, 'create_webhook_endpoint', {
    name: 'Slack events (probe)', prompt: 'Handle this Slack event.',
    verification: { algorithm: 'hmac-sha256', encoding: 'hex', header: 'x-slack-signature', prefix: 'v0=', template: 'v0:{timestamp}:{body}', timestamp_header: 'x-slack-request-timestamp', secret: SLACK_SECRET },
  })
  const slackTrigger = (await poll('the Slack trigger', () => customTriggers(agent.slug), (list) => list.length === 2)).find((t) => t.name === 'Slack events (probe)')
  const slackUrl = JSON.parse(slackTrigger.triggerConfig).url
  const challenge = await send(slackUrl, { body: JSON.stringify({ token: 'x', challenge: 'probe<b>challenge</b>', type: 'url_verification' }), headers: { 'content-type': 'application/json' } })
  check('Slack url_verification is answered with the challenge (text/plain, nosniff), before any signature', challenge.status === 200 && challenge.text === 'probe<b>challenge</b>' && challenge.type?.startsWith('text/plain') && challenge.nosniff === 'nosniff', `${challenge.status} ${challenge.type}`)
  const slackBody = 'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&command=%2Fweather&text=94070'
  const slackSign = (ts) => ({ 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': String(ts), 'x-slack-signature': `v0=${createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${slackBody}`).digest('hex')}` })
  const now = Math.floor(Date.now() / 1000)
  check('a fresh Slack-signed request verifies', (await send(slackUrl, { body: slackBody, headers: slackSign(now) })).status === 200)
  check('a Slack request replayed 10 minutes later → 401', (await send(slackUrl, { body: slackBody, headers: slackSign(now - 600) })).status === 401)
  const slackSessions = await poll('the Slack trigger session', () => triggerSessions(slackTrigger.id), (list) => list.length >= 1)
  check('the verified Slack request (not the handshake) started one session', slackSessions.length === 1)

  // ── Other registration handshakes ─────────────────────────────────────────
  const meta = await send(`${slackUrl}?hub.mode=subscribe&hub.challenge=meta-123&hub.verify_token=t`, { method: 'GET' })
  check('Meta hub.challenge is echoed', meta.status === 200 && meta.text === 'meta-123')
  const graph = await send(`${slackUrl}?validationToken=Graph%20Token%201`, { method: 'POST' })
  check('MS Graph validationToken is echoed decoded', graph.status === 200 && graph.text === 'Graph Token 1')
  const sns = await send(slackUrl, { body: JSON.stringify({ SubscribeURL: 'https://attacker.test/confirm' }), headers: { 'x-amz-sns-message-type': 'SubscriptionConfirmation', 'content-type': 'text/plain' } })
  check('SNS SubscriptionConfirmation gets a generic 200 and its URL is never fetched', sns.status === 200 && sns.text === '{"ok":true}')

  // ── Microsoft Teams: Bot Connector token, checked against Microsoft's live keys ──
  const teamsId = `whep_${randomUUID()}`
  const appId = '00000000-0000-4000-8000-0000000000a1'
  const tenantId = '00000000-0000-4000-8000-0000000000b2'
  const record = { id: teamsId, scope: 'local', name: 'Teams (probe)', status: 'active', verification: { algorithm: 'microsoft-teams', app_id: appId, tenant_id: tenantId }, filterExp: null, createdAt: new Date().toISOString(), disabledAt: null }
  // Seeded as Teams setup would mint it: setup itself needs a real Microsoft bot.
  execFileSync('sqlite3', [path.join(DATA_DIR, 'superagent.db'),
    `INSERT INTO app_records (key, value, revision, updated_at) VALUES ('webhook-relay-endpoint:${teamsId}', '${JSON.stringify(record).replace(/'/g, "''")}', 1, ${Date.now()})`])
  const teamsUrl = `${PUBLIC}/hooks/${teamsId}`
  const activity = JSON.stringify({ type: 'message', channelId: 'msteams', serviceUrl: 'https://smba.trafficmanager.net/amer/', recipient: { id: `28:${appId}` }, conversation: { id: 'c', tenantId }, channelData: { tenant: { id: tenantId } }, text: 'hi' })
  const noToken = await send(teamsUrl, { body: activity, headers: { 'content-type': 'application/json' } })
  check('Teams activity without a Bot Connector token → 401', noToken.status === 401 && noToken.text.includes('Missing Teams token'), noToken.text)
  const forged = 'eyJhbGciOiJSUzI1NiIsImtpZCI6ImZvcmdlZCIsInR5cCI6IkpXVCJ9.' +
    Buffer.from(JSON.stringify({ iss: 'https://api.botframework.com', aud: appId, exp: now + 3600, serviceurl: 'https://smba.trafficmanager.net/amer/' })).toString('base64url') + '.c2lnbmF0dXJl'
  const forgedRes = await send(teamsUrl, { body: activity, headers: { 'content-type': 'application/json', authorization: `Bearer ${forged}` } })
  check('Teams activity with a forged token → 401 after fetching Microsoft\'s signing keys', forgedRes.status === 401 && forgedRes.text.includes('Invalid Teams token'), `${forgedRes.status} ${forgedRes.text}`)
  const teamsHandshake = await send(`${teamsUrl}?validationToken=echo`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  check('a Teams endpoint answers no unauthenticated handshake', teamsHandshake.status === 401)
  const otherTenant = await send(teamsUrl, { body: activity.replaceAll(tenantId, '00000000-0000-4000-8000-0000000000ff'), headers: { 'content-type': 'application/json', authorization: `Bearer ${forged}` } })
  check('Teams activity for another tenant → 401 before any token check', otherTenant.status === 401 && otherTenant.text.includes('identity'))

  // ── Per-endpoint rate limit (120/min), on a fresh endpoint ────────────────
  await hostTool(agent.slug, 'create_webhook_endpoint', { name: 'Rate limit (probe)', prompt: 'n/a', filter_exp: 'false' })
  const rlTrigger = (await poll('the rate-limit trigger', () => customTriggers(agent.slug), (list) => list.length === 3)).find((t) => t.name === 'Rate limit (probe)')
  const rlUrl = JSON.parse(rlTrigger.triggerConfig).url
  const codes = []
  for (let i = 0; i < 125; i++) codes.push((await send(rlUrl, { body: `{"i":${i}}`, headers: { 'content-type': 'application/json' } })).status)
  const firstLimited = codes.indexOf(429)
  check('the 121st delivery in a minute → 429', firstLimited === 120 && codes.slice(0, 120).every((c) => c === 200), `first 429 at #${firstLimited + 1}`)

  // ── Settings: what a switch would cut off, then switching off and back ────
  const described = await api('GET', '/api/webhook-relay/settings')
  check('Settings count the webhook triggers a switch would cut off', described.dependents.webhookTriggers >= 3, JSON.stringify(described.dependents))
  const off = await api('PUT', '/api/webhook-relay/settings', { provider: 'none', publicUrl: PUBLIC, port: LISTENER.port, host: LISTENER.host })
  const offHook = await send(slackUrl, { body: slackBody, headers: slackSign(Math.floor(Date.now() / 1000)) })
  check('switched off, the relay stops receiving and its listener closes', off.status.kind === 'unavailable' && offHook.status !== 200, `kind ${off.status.kind}, delivery ${offHook.status}`)
  const backOn = await api('PUT', '/api/webhook-relay/settings', { provider: 'local', publicUrl: PUBLIC, port: LISTENER.port, host: LISTENER.host })
  const restored = await poll('deliveries after switching back', async () => (await send(slackUrl, { body: slackBody, headers: slackSign(Math.floor(Date.now() / 1000)) })).status, (s) => s === 200, 20_000)
  check('switched back, the same endpoint URLs receive again', backOn.status.available && restored === 200)

  // ── Teardown: cancelling the trigger disables its URL ─────────────────────
  await api('DELETE', `/api/webhook-triggers/${trigger.id}`)
  const gone = await poll('the disabled endpoint', async () => (await send(hookUrl, { body: mainPush, headers: githubHeaders(SECRET_2, mainPush) })).status, (s) => s === 404, 20_000)
  check('a cancelled trigger\'s URL answers 404', gone === 404)
  const unknown = await send(`${PUBLIC}/hooks/whep_${randomUUID()}`, { body: '{}' })
  const appRoute = await send(`${PUBLIC}/api/agents`, { method: 'GET' })
  check('unknown endpoints and app routes → 404 through the tunnel (the app API is not exposed)', unknown.status === 404 && appRoute.status === 404)
  // Cloudflare's edge refuses encoded traversal itself (400); the listener answers 404.
  const malformedEdge = await send(`${PUBLIC}/hooks/..%2f..%2fapi%2fagents`, { body: '{}' })
  const malformedDirect = await send(`http://${LISTENER.host}:${LISTENER.port}/hooks/..%2f..%2fapi%2fagents`, { body: '{}' })
  check('encoded path traversal never reaches the app', [400, 404].includes(malformedEdge.status) && malformedDirect.status === 404, `edge ${malformedEdge.status}, listener ${malformedDirect.status}`)

  console.log(`\n${results.length - failures}/${results.length} checks passed`)
  process.exit(failures ? 1 : 0)
}

main().catch((error) => {
  console.error('Probe aborted:', error)
  process.exit(2)
})
