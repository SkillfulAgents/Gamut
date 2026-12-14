import { getAgentIntegration } from '../services/agent-integration-service'
import { agentIntegrationManager, type OutboundReceipt, type OutboundSender } from './agent-integration-manager'
import { integrationRelays } from './relay-transport'
import type { IntegrationTransport } from './transport'
import type { IntegrationToolInvocation } from './types'

/**
 * The commands and status reads of the integrations' live connections, for a
 * caller that may not run in the process that holds them, such as an API
 * route. Arguments and results are plain data, so a call can cross processes.
 *
 * Where the integration manager runs in the caller's process, they go straight
 * to it. A deployment whose callers run elsewhere passes its own to
 * `setIntegrationConnections` at boot.
 */
export interface IntegrationConnections {
  addIntegration(id: string): Promise<void>
  removeIntegration(id: string): Promise<void>
  pauseIntegration(id: string): Promise<void>
  resumeIntegration(id: string): Promise<void>
  integrationCreated(id: string): Promise<void>
  reconcileAccess(id: string): Promise<void>
  clearSessionById(sessionId: string): Promise<void>
  notifyAccessApproved(integrationId: string, externalId: string): Promise<void>
  releaseExternalSession(integrationId: string, externalId: string): Promise<void>
  /** The chat whose session gets the replies to a message sent on `chatId`. */
  outboundSessionDestination(integrationId: string, chatId: string, messageId?: string): Promise<string>
  /**
   * Records a message sent on the agent's behalf in the session of the chat `externalId`.
   * `sentBy` is the integration row as read before the send: the receipt is dropped when the
   * integration's identity changed since.
   */
  recordOutboundMessage(sentBy: OutboundSender, externalId: string, receipt: OutboundReceipt): Promise<void>
  /** A deleted integration's registration with the webhook relay ends: what was already claimed for it is discarded. */
  removeRelayRegistration(id: string): Promise<void>
  isIntegrationConnected(id: string): Promise<boolean>
  /** The path the live connection runs on, if it has one and reports it. */
  integrationTransport(id: string): Promise<IntegrationTransport | null>
  /** Whether the integration has a live connection, after one try to connect one that has none. */
  ensureConnected(id: string): Promise<boolean>
  /**
   * A tool of the integration's live connection that `caller` may run. Null
   * when the integration has no live connection, or no such tool for this
   * caller. What the tool throws reaches whoever executes it, as the tool
   * threw it.
   */
  findTool(integrationId: string, toolName: string, caller: ToolCaller): Promise<ConnectionTool | null>
}

/** Who runs a tool: the agent, on one of the integration's chats when it names one, or a person managing the installation. */
export type ToolCaller = { source: 'agent'; externalId?: string } | { source: 'management'; userId: string }

export interface ConnectionTool {
  execute(input: unknown): Promise<unknown>
}

export const localIntegrationConnections: IntegrationConnections = {
  addIntegration: (id) => agentIntegrationManager.addIntegration(id),
  removeIntegration: (id) => agentIntegrationManager.removeIntegration(id),
  pauseIntegration: (id) => agentIntegrationManager.pauseIntegration(id),
  resumeIntegration: (id) => agentIntegrationManager.resumeIntegration(id),
  integrationCreated: (id) => agentIntegrationManager.integrationCreated(id),
  reconcileAccess: (id) => agentIntegrationManager.reconcileAccess(id),
  clearSessionById: (sessionId) => agentIntegrationManager.clearSessionById(sessionId),
  notifyAccessApproved: (integrationId, externalId) => agentIntegrationManager.notifyAccessApproved(integrationId, externalId),
  releaseExternalSession: (integrationId, externalId) => agentIntegrationManager.releaseExternalSession(integrationId, externalId),
  removeRelayRegistration: async (id) => integrationRelays.remove(id),

  async outboundSessionDestination(integrationId, chatId, messageId) {
    const connector = agentIntegrationManager.getConnector(integrationId)
    const integration = connector ? await getAgentIntegration(integrationId) : null
    if (!connector || !integration) return chatId
    return connector.outboundSessionDestination({ integration, externalId: chatId }, messageId)
  },

  recordOutboundMessage: (sentBy, externalId, receipt) => agentIntegrationManager.recordOutboundMessage(sentBy, externalId, receipt),
  isIntegrationConnected: async (id) => agentIntegrationManager.isIntegrationConnected(id),
  integrationTransport: async (id) => agentIntegrationManager.integrationTransport(id),

  async ensureConnected(id) {
    if (agentIntegrationManager.getConnector(id)) return true
    console.warn(`[agent-integrations] No live connection for ${id}. Attempting reconnect.`)
    try { await agentIntegrationManager.addIntegration(id) } catch { /* reported by the manager */ }
    return agentIntegrationManager.getConnector(id) !== undefined
  },

  async findTool(integrationId, toolName, caller) {
    const connector = agentIntegrationManager.getConnector(integrationId)
    const integration = connector ? await getAgentIntegration(integrationId) : null
    if (!connector || !integration) return null
    const externalId = caller.source === 'agent' ? caller.externalId ?? '' : ''
    const tool = connector.getTools({ integration, externalId }).find(tool => tool.name === toolName)
    if (!tool) return null
    // Agent-only by default; `management` is for the person, `both` for either.
    const allowed = caller.source === 'management' ? tool.exposure === 'management' || tool.exposure === 'both' : tool.exposure !== 'management'
    if (!allowed) return null
    const invocation: IntegrationToolInvocation = caller.source === 'management' ? { source: 'management', userId: caller.userId } : { source: 'agent' }
    return { execute: (input) => tool.execute(input, invocation) }
  },
}
let current: IntegrationConnections = localIntegrationConnections

/** Set once at boot by a deployment with its own. A test passes null to go back to the local one. */
export function setIntegrationConnections(connections: IntegrationConnections | null): void {
  current = connections ?? localIntegrationConnections
}

export function integrationConnections(): IntegrationConnections {
  return current
}
