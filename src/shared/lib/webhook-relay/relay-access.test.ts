import { afterEach, expect, it, vi } from 'vitest'

const relay = vi.hoisted(() => ({
  snapshot: vi.fn(() => ({ available: true })),
  disableEndpoint: vi.fn(async (_scope: string, _endpointId: string) => {}),
}))
vi.mock('./index', () => ({ getWebhookRelay: () => relay }))

import { setWebhookRelayAccess, webhookRelayAccess, type WebhookRelayAccess } from './relay-access'

afterEach(() => setWebhookRelayAccess(null))

it('goes to the relay of this process by default', async () => {
  expect(await webhookRelayAccess().snapshot()).toEqual({ available: true })
  await webhookRelayAccess().disableEndpoint('member_1', 'whep_1')
  expect(relay.disableEndpoint).toHaveBeenCalledExactlyOnceWith('member_1', 'whep_1')
})

it('goes to the access a deployment set, and back to the local one after null', async () => {
  const own = { snapshot: vi.fn(async () => ({ available: false })) } as unknown as WebhookRelayAccess
  setWebhookRelayAccess(own)
  expect(await webhookRelayAccess().snapshot()).toEqual({ available: false })
  setWebhookRelayAccess(null)
  expect(await webhookRelayAccess().snapshot()).toEqual({ available: true })
})
