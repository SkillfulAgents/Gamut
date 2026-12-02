import { IntegrationSetupError, type IntegrationProviderSetup } from '../agent-integrations/setup-types'
import { CHAT_AGENT_GUIDES } from './agent-guides'
import { teamsBotConfigSchema, withoutHostOwnedConfig, type TeamsConfig } from './config-schema'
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
    await testTeamsCredentials(teamsBotConfigSchema.parse(input))
    return { valid: true }
  },
  async prepare(input, context) {
    // The directory creates the bot credentials. Never accept a client-supplied identity or relay here.
    if (context.provisioning) return { config: {}, relay: true, status: 'active' }
    const config = teamsBotConfigSchema.parse(withoutHostOwnedConfig('teams', inputSchema.parse(input)))
    await testTeamsCredentials(config)
    if (config.deliveryMode === 'socket') return { config }
    return { config, relay: true, verification: { algorithm: 'microsoft-teams', app_id: config.appId, tenant_id: config.tenantId } }
  },
}
