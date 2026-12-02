import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import type { AgentIntegrationProvider } from '@shared/lib/agent-integrations/provider-types'
import type { ComponentType } from 'react'
import type { ApiAgent } from '@shared/lib/types/api'
import type { IntegrationMessageProps } from './messages/types'

export interface IntegrationSetupProps {
  agentSlug: string
  onClose: () => void
  /** Starting values an agent suggested when it handed the setup over; a form reads the ones it knows. */
  initial?: Record<string, string>
  /** Replaces opening the new integration's page, for setup started from a session. */
  onIntegrationCreated?: (integrationId: string) => void
}

/**
 * Renderer-only provider definition; independent of host implementations.
 * Whether a provider can be set up on this deployment is the server's answer
 * (`/api/agent-integrations/providers`), not a flag here.
 */
export interface IntegrationSetupProvider {
  slug: AgentIntegrationProvider
  label: string
  /** What connecting it gets you, in a few words, for the list of providers. */
  description: string
  unavailableReason?: string
  managementAccess?: 'user' | 'owner'
  Setup: ComponentType<IntegrationSetupProps>
  Settings?: ComponentType<{ integration: PublicAgentIntegration; canManageAccess?: boolean }>
  ConnectionSettings?: ComponentType<{ integration: PublicAgentIntegration }>
  /** A catalog may require additional artwork when updating an app's icon. */
  appIconFields?: (agent: ApiAgent) => Promise<{ icon: string; outlineIcon?: string }>
  /** Preview of a message this provider delivered into a session; the generic card otherwise. */
  Message?: ComponentType<IntegrationMessageProps>
  iconClassName?: string
}
