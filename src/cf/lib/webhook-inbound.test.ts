import { afterEach, describe, expect, it } from 'vitest'
import { installWebhookInbound, webhookInbound, type WebhookInbound } from '@shared/lib/webhook-relay/local/inbound'
import { installCloudflareWebhookInbound, serveWebhook } from './webhook-inbound'
import { isWebhookPath } from './webhook-path'

let previous: WebhookInbound

afterEach(() => {
  if (previous) installWebhookInbound(previous)
})

describe('the local webhook relay on Cloudflare', () => {
  it('answers the relay\'s routes at the Worker\'s own address, and nothing else', () => {
    expect(isWebhookPath('/hooks/whep_00000000-0000-4000-8000-000000000000')).toBe(true)
    expect(isWebhookPath('/hooks/_probe')).toBe(true)
    expect(isWebhookPath('/hooks')).toBe(false)
    expect(isWebhookPath('/api/hooks/x')).toBe(false)
    expect(isWebhookPath('/webhooks/x')).toBe(false)
  })

  it('hands requests to the relay while it runs here, and answers 404 before and after', async () => {
    previous = webhookInbound()
    installCloudflareWebhookInbound()
    const inbound = webhookInbound()
    expect(inbound.mode).toBe('mounted')

    expect((await serveWebhook(new Request('https://org.example.com/hooks/whep_x', { method: 'POST' }))).status).toBe(404)
    const listener = await inbound.listen({ host: '0.0.0.0', port: 47892, handle: async (request) => Response.json({ relayed: new URL(request.url).pathname }) })
    const relayed = await serveWebhook(new Request('https://org.example.com/hooks/whep_x', { method: 'POST' }))
    expect(await relayed.json()).toEqual({ relayed: '/hooks/whep_x' })

    await listener.close()
    const closed = await serveWebhook(new Request('https://org.example.com/hooks/whep_x', { method: 'POST' }))
    expect(closed.status).toBe(404)
    expect(await closed.json()).toEqual({ message: 'Not found' })
  })

  it('keeps the newer relay\'s handler when an older one closes late', async () => {
    previous = webhookInbound()
    installCloudflareWebhookInbound()
    const older = await webhookInbound().listen({ host: '', port: 0, handle: async () => new Response('older') })
    await webhookInbound().listen({ host: '', port: 0, handle: async () => new Response('newer') })
    await older.close()
    expect(await (await serveWebhook(new Request('https://org.example.com/hooks/x'))).text()).toBe('newer')
  })
})
