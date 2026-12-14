import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

vi.mock('@shared/lib/db', () => ({ db: {} }))
const manager = vi.hoisted(() => ({
  pauseIntegration: vi.fn(async (_id: string) => {}),
  join: vi.fn(async (_input: unknown, _invocation?: unknown): Promise<unknown> => ({ joined: true })),
}))
vi.mock('@shared/lib/agent-integrations/agent-integration-manager', () => ({ agentIntegrationManager: {
  pauseIntegration: manager.pauseIntegration,
  isIntegrationConnected: () => true,
  integrationTransport: () => null,
  getConnector: () => ({ getTools: () => [{ name: 'join', exposure: 'both', description: '', inputSchema: {}, execute: manager.join }] }),
} }))
vi.mock('@shared/lib/services/agent-integration-service', () => ({ getAgentIntegration: async (id: string) => ({ id }) }))
const relays = vi.hoisted(() => ({ remove: vi.fn((_id: string) => {}) }))
vi.mock('@shared/lib/agent-integrations/relay-transport', () => ({ integrationRelays: relays }))
const relay = vi.hoisted(() => ({ createEndpoint: vi.fn() }))
vi.mock('@shared/lib/webhook-relay', async (importOriginal) => ({
  ...await importOriginal<typeof import('@shared/lib/webhook-relay')>(),
  getWebhookRelay: () => ({ snapshot: () => ({ available: true, transport: 'realtime' }), createEndpoint: relay.createEndpoint }),
}))
// The wire: what a caller sends is served as the task manager object serves it.
const wire = vi.hoisted(() => ({ calls: [] as string[][] }))
vi.mock('../objects/cloudflare-task-manager', () => ({
  callServiceInTaskManager: async (_env: unknown, service: string, method: string, argsJson: string) => {
    wire.calls.push([service, method, argsJson])
    return (await import('./task-manager-services')).serveServiceCall(service, method, argsJson)
  },
}))

import { IntegrationPolicyError } from '@shared/lib/agent-integrations/errors'
import { UndeliveredMessageError } from '@shared/lib/chat-integrations/chat-delivery'
import { WebhookRelayUnavailableError } from '@shared/lib/webhook-relay/errors'
import { cloudflareIntegrationConnections, cloudflareWebhookRelayAccess, serveServiceCall } from './task-manager-services'

const env = {} as Parameters<typeof cloudflareIntegrationConnections>[0]

beforeEach(() => {
  vi.clearAllMocks()
  wire.calls.length = 0
})

describe('the integration connections, from an isolate that does not hold them', () => {
  it('send a command and a status read to the task manager object', async () => {
    const connections = cloudflareIntegrationConnections(env)
    await connections.pauseIntegration('int_1')
    expect(manager.pauseIntegration).toHaveBeenCalledExactlyOnceWith('int_1')
    expect(await connections.isIntegrationConnected('int_1')).toBe(true)
    expect(await connections.integrationTransport('int_1')).toBeNull()
    expect(wire.calls).toEqual([
      ['integrations', 'pauseIntegration', '["int_1"]'],
      ['integrations', 'isIntegrationConnected', '["int_1"]'],
      ['integrations', 'integrationTransport', '["int_1"]'],
    ])
  })

  it("end a deleted integration's relay registration where it is kept", async () => {
    await cloudflareIntegrationConnections(env).removeRelayRegistration('int_1')

    expect(wire.calls).toEqual([['integrations', 'removeRelayRegistration', '["int_1"]']])
    expect(relays.remove).toHaveBeenCalledExactlyOnceWith('int_1')
  })

  it('run a tool where its connection is', async () => {
    const connections = cloudflareIntegrationConnections(env)
    expect(await connections.findTool('int_1', 'leave', { source: 'agent' })).toBeNull()
    const tool = await connections.findTool('int_1', 'join', { source: 'management', userId: 'user_1' })
    expect(await tool!.execute({ url: 'x' })).toEqual({ joined: true })
    expect(manager.join).toHaveBeenCalledExactlyOnceWith({ url: 'x' }, { source: 'management', userId: 'user_1' })
  })

  it("hand over a tool's error as the class it was thrown as, with its fields", async () => {
    const tool = (await cloudflareIntegrationConnections(env).findTool('int_1', 'join', { source: 'agent' }))!

    manager.join.mockRejectedValueOnce(new IntegrationPolicyError('The agent is not in a meeting right now.'))
    const refusal = await tool.execute({}).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(IntegrationPolicyError)
    expect((refusal as Error).message).toBe('The agent is not in a meeting right now.')

    const thrown = new UndeliveredMessageError([{ source: 'the second half' } as never], new Error('not_in_channel'))
    manager.join.mockRejectedValueOnce(thrown)
    const undelivered = await tool.execute({}).catch((error: unknown) => error) as UndeliveredMessageError
    expect(undelivered).toBeInstanceOf(UndeliveredMessageError)
    expect(undelivered.undeliveredText).toBe('the second half')
    expect((undelivered.cause as Error).message).toBe('not_in_channel')
    // An error report still points at where each was thrown.
    expect(undelivered.stack).toBe(thrown.stack)
    expect((undelivered.cause as Error).stack).toBe((thrown.cause as Error).stack)

    manager.join.mockImplementationOnce(async () => z.object({ url: z.string() }).parse({}))
    const invalid = await tool.execute({}).catch((error: unknown) => error) as z.ZodError
    expect(invalid).toBeInstanceOf(z.ZodError)
    expect(invalid.issues[0].path).toEqual(['url'])

    class UpstreamError extends Error {}
    manager.join.mockRejectedValueOnce(new UpstreamError('Recall.ai request failed (500)'))
    const fault = await tool.execute({}).catch((error: unknown) => error) as Error
    expect(fault).not.toBeInstanceOf(IntegrationPolicyError)
    expect(fault.message).toBe('Recall.ai request failed (500)')
  })
})

describe('the webhook relay, from an isolate that does not run it', () => {
  it('reads its status and hands over why an endpoint could not be made', async () => {
    const access = cloudflareWebhookRelayAccess(env)
    expect(await access.snapshot()).toEqual({ available: true, transport: 'realtime' })

    relay.createEndpoint.mockRejectedValueOnce(new WebhookRelayUnavailableError('platform_disconnected'))
    const unavailable = await access.createEndpoint('member_1', { name: 'Orders' }).catch((error: unknown) => error) as WebhookRelayUnavailableError
    expect(unavailable).toBeInstanceOf(WebhookRelayUnavailableError)
    expect(unavailable.reason).toBe('platform_disconnected')
    expect(relay.createEndpoint).toHaveBeenCalledExactlyOnceWith('member_1', { name: 'Orders' })
  })
})

it('serves only the calls of its services', async () => {
  await expect(serveServiceCall('integrations', 'findTool', '[]')).rejects.toThrow('serves no integrations.findTool call')
  await expect(serveServiceCall('integrations', 'constructor', '[]')).rejects.toThrow('serves no integrations.constructor call')
  await expect(serveServiceCall('settings', 'read', '[]')).rejects.toThrow('serves no settings.read call')
})
