import { agentIntegrationRegistry } from './registry'
import { clampIntegrationText, INTEGRATION_MESSAGE_LIMITS, type IntegrationMessageDisplay, type IntegrationMessagePresentation } from './message-display-schema'
import type { AgentIntegrationRecord } from './types'

/** The receipt already has the full sent body. Store just the details needed to present its destination. */
export async function sentMessageDisplay(
  integration: AgentIntegrationRecord,
  { externalId, title, senderName, presentation }: {
    externalId: string
    title?: string | null
    senderName?: string
    presentation?: IntegrationMessagePresentation
  },
): Promise<IntegrationMessageDisplay> {
  let source = presentation?.source
  if (!source) {
    const { type } = await agentIntegrationRegistry.describeTarget(integration.provider, externalId)
    const kind = type === 'thread' || type === 'email-thread' ? 'thread'
      : type === 'channel' || type === 'group' ? type : 'direct'
    source = { kind, title: title ? clampIntegrationText(title, INTEGRATION_MESSAGE_LIMITS.label) : undefined }
  }
  const name = senderName && clampIntegrationText(senderName, INTEGRATION_MESSAGE_LIMITS.name)
  const display = agentIntegrationRegistry.messageDisplay(integration, {
    ...presentation,
    event: { type: 'sent', label: 'Sent by agent' },
    source,
    request: presentation?.request ?? (name ? { text: '', author: { name } } : undefined),
  }, agentIntegrationRegistry.getDefinition(integration.provider)?.family ?? 'chat')
  return { ...display, direction: 'sent' }
}
