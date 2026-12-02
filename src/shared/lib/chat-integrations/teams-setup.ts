import { IntegrationSetupError, type IntegrationProviderSetup } from '../agent-integrations/setup-types'
import { teamsVerificationProfile } from './teams-webhooks'
import { CHAT_AGENT_GUIDES } from './agent-guides'
import { teamsConfigSchema, withoutHostOwnedConfig, type TeamsConfig } from './config-schema'
import { inputSchema } from './setup-schema'

export async function testTeamsCredentials(config: TeamsConfig): Promise<void> {
  const { TeamsApi } = await import('./teams-api')
  try {
    await new TeamsApi(config).checkCredentials()
  } catch {
    throw new IntegrationSetupError('Microsoft could not verify these credentials. Check the tenant ID, application ID, and client secret value for this Teams bot.')
  }
}

export const teamsSetup: IntegrationProviderSetup = {
  agentGuide: CHAT_AGENT_GUIDES.teams,
  async testCredentials(input) {
    await testTeamsCredentials(teamsConfigSchema.parse(input))
    return { valid: true }
  },
  async prepare(input) {
    const config = teamsConfigSchema.parse(withoutHostOwnedConfig('teams', inputSchema.parse(input)))
    await testTeamsCredentials(config)
    if (config.deliveryMode === 'socket') return { config }
    return { config, relay: true, verification: teamsVerificationProfile(config) }
  },
}
