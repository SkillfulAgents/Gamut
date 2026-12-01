import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const manager = vi.hoisted(() => ({
  connected: true,
  pauseIntegration: vi.fn(async (_id: string) => {}),
  addIntegration: vi.fn(async (_id: string) => {}),
  join: vi.fn(async (_input: unknown, _invocation?: unknown) => ({ joined: true })),
  recordOutboundMessage: vi.fn(async (_integration: unknown, _externalId: string, _receipt: unknown) => {}),
}))
vi.mock('./agent-integration-manager', () => ({ agentIntegrationManager: {
  isIntegrationConnected: () => manager.connected,
  pauseIntegration: manager.pauseIntegration,
  addIntegration: manager.addIntegration,
  recordOutboundMessage: manager.recordOutboundMessage,
  getConnector: () => (manager.connected ? {
    outboundSessionDestination: async ({ externalId }: { externalId: string }, messageId?: string) => `${externalId}:${messageId}`,
    getTools: () => [
      { name: 'join', exposure: 'both', description: '', inputSchema: {}, execute: manager.join },
      { name: 'note', description: '', inputSchema: {}, execute: manager.join },
      { name: 'recording', exposure: 'management', description: '', inputSchema: {}, execute: manager.join },
    ],
  } : undefined),
} }))
vi.mock('../services/agent-integration-service', () => ({ getAgentIntegration: async (id: string) => ({ id }) }))
const relays = vi.hoisted(() => ({ remove: vi.fn((_id: string) => {}) }))
vi.mock('./relay-transport', () => ({ integrationRelays: relays }))

import { integrationConnections, setIntegrationConnections, type IntegrationConnections } from './integration-connections'

beforeEach(() => {
  vi.clearAllMocks()
  manager.connected = true
})
afterEach(() => setIntegrationConnections(null))

it('goes to the integration manager of this process by default', async () => {
  expect(await integrationConnections().isIntegrationConnected('int_1')).toBe(true)
  await integrationConnections().pauseIntegration('int_1')
  expect(manager.pauseIntegration).toHaveBeenCalledExactlyOnceWith('int_1')
})

it('goes to the connections a deployment set, and back to the local ones after null', async () => {
  const own = { isIntegrationConnected: vi.fn(async () => false) } as unknown as IntegrationConnections
  setIntegrationConnections(own)
  expect(await integrationConnections().isIntegrationConnected('int_1')).toBe(false)
  setIntegrationConnections(null)
  expect(await integrationConnections().isIntegrationConnected('int_1')).toBe(true)
})

it("ends a deleted integration's relay registration in this process by default", async () => {
  await integrationConnections().removeRelayRegistration('int_1')
  expect(relays.remove).toHaveBeenCalledExactlyOnceWith('int_1')
})

it('tries once to connect an integration that has no live connection', async () => {
  expect(await integrationConnections().ensureConnected('int_1')).toBe(true)
  expect(manager.addIntegration).not.toHaveBeenCalled()
  manager.connected = false
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  expect(await integrationConnections().ensureConnected('int_1')).toBe(false)
  expect(manager.addIntegration).toHaveBeenCalledExactlyOnceWith('int_1')
  warning.mockRestore()
})

it('finds for each caller only the tools exposed to it, and runs them as that caller', async () => {
  const connections = integrationConnections()
  const person = { source: 'management', userId: 'user_1' } as const
  expect(await connections.findTool('int_1', 'note', person)).toBeNull()
  expect(await connections.findTool('int_1', 'recording', { source: 'agent' })).toBeNull()
  expect(await connections.findTool('int_1', 'missing', { source: 'agent' })).toBeNull()

  expect(await (await connections.findTool('int_1', 'join', person))!.execute({ url: 'x' })).toEqual({ joined: true })
  expect(manager.join).toHaveBeenLastCalledWith({ url: 'x' }, { source: 'management', userId: 'user_1' })
  await (await connections.findTool('int_1', 'note', { source: 'agent', externalId: 'chat_1' }))!.execute({})
  expect(manager.join).toHaveBeenLastCalledWith({}, { source: 'agent' })
})

it('finds no tool of an integration with no live connection', async () => {
  manager.connected = false
  expect(await integrationConnections().findTool('int_1', 'join', { source: 'agent' })).toBeNull()
})

it('records a sent message in the session of the chat that gets its replies', async () => {
  const connections = integrationConnections()
  expect(await connections.outboundSessionDestination('int_1', 'chat_1', 'msg_1')).toBe('chat_1:msg_1')
  const sentBy = { id: 'int_1', agentSlug: 'sales', provider: 'slack', config: '{"botToken":"xoxb-A"}', createdByUserId: 'user_1' }
  await connections.recordOutboundMessage(sentBy, 'chat_1:msg_1', { message: 'Hello' })
  expect(manager.recordOutboundMessage).toHaveBeenCalledExactlyOnceWith(sentBy, 'chat_1:msg_1', { message: 'Hello' })

  manager.connected = false
  expect(await connections.outboundSessionDestination('int_1', 'chat_1', 'msg_1')).toBe('chat_1')
})
