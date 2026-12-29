// @libsql-must-pass
/**
 * `/hooks/<id>` as the real app mounts it (src/api/index.ts), with auth mode
 * on: senders have no session, and the relay is the only check. The relay is
 * the host's own, on a test database.
 */
import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'

vi.hoisted(() => {
  process.env.AUTH_MODE = 'true'
})
let handle: TestDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))

import { switchableWebhookRelay } from '@shared/lib/webhook-relay'
import type { RelayEvent } from '@shared/lib/webhook-relay/types'
import app from './index'

const SECRET = 'hooks-mount-secret'
const verification = {
  algorithm: 'hmac-sha256' as const, encoding: 'hex' as const, header: 'x-hub-signature-256', prefix: 'sha256=', template: '{body}', secret: SECRET,
}

function deliver(id: string, body: string, secret = SECRET) {
  return app.request(`http://10.0.0.5:47891/hooks/${id}?source=test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
    body,
  })
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubEnv('WEBHOOK_RELAY_PROVIDER', 'local')
  vi.stubEnv('WEBHOOK_RELAY_PUBLIC_URL', 'https://agents.example.test')
  handle = await createTestDatabase()
})
afterAll(async () => {
  await switchableWebhookRelay().stop()
  vi.unstubAllEnvs()
  await handle.close()
})

describe('/hooks', () => {
  it('asks senders to retry until the relay runs, then takes signed webhooks with no session', async () => {
    const early = await deliver('whep_00000000-0000-4000-8000-000000000000', '{}')
    expect(early.status).toBe(503)
    expect(early.headers.get('retry-after')).toBe('60')

    const relay = switchableWebhookRelay()
    await relay.start()
    const { id, url } = await relay.createEndpoint('local', { name: 'GitHub', verification })
    expect(url).toBe(`https://agents.example.test/hooks/${id}`)
    const received: RelayEvent[] = []
    relay.register({ id: 'test', scope: 'local', endpointIds: [id], accept: async (events) => {
      received.push(...events)
      return 'accepted'
    } })

    const body = JSON.stringify({ action: 'opened' })
    const accepted = await deliver(id, body)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true })
    expect((await deliver(id, body, 'wrong')).status).toBe(401)
    await vi.waitFor(() => expect(received).toHaveLength(1))
    // The address senders use, not the one the request reached the app at.
    expect(received[0].payload).toMatchObject({ verified: true, body, url: `https://agents.example.test/hooks/${id}?source=test` })
  })

  it('opens nothing else: unknown ids are 404 and the API still needs a session', async () => {
    expect((await deliver('whep_00000000-0000-4000-8000-000000000000', '{}')).status).toBe(404)
    expect((await app.request('/hooks/')).status).toBe(404)
    expect((await app.request('/api/webhook-relay/settings')).status).toBe(401)
  })
})
