import { and, eq, sql } from 'drizzle-orm'
import { setUpIntegrationWebhooks, updateIntegrationRelayVerification } from '../agent-integrations/relay-transport'
import { integrationRelayBindingSchema, type IntegrationRelayBinding } from '../agent-integrations/transport'
import type { AgentIntegrationRecord } from '../agent-integrations/types'
import { db } from '../db'
import { changesOf } from '../db/batch'
import { chatIntegrations } from '../db/schema'
import { teamsConfigSchema, type TeamsConfig } from './config-schema'
import { chatDefinitions } from './definitions'

export function teamsVerificationProfile({ appId, tenantId }: TeamsConfig) {
  return { algorithm: 'microsoft-teams' as const, app_id: appId, tenant_id: tenantId }
}

/** Older HTTPS previews stored the Gamut callback in messagingEndpoint. Upgrade their existing installation in place. */
export async function upgradeTeamsWebhook(record: AgentIntegrationRecord, config: TeamsConfig): Promise<TeamsConfig> {
  if (config.deliveryMode !== 'https' || !config.messagingEndpoint) return config
  const profile = teamsVerificationProfile(config)
  const installation = and(eq(chatIntegrations.id, record.id), eq(chatIntegrations.provider, 'teams'))
  const superseded = new Error('The Teams installation changed while upgrading its messaging endpoint.')
  const save = async (binding: IntegrationRelayBinding) => {
    const relay = JSON.stringify(integrationRelayBindingSchema.parse(binding))
    const result = await db.update(chatIntegrations)
      .set({ config: sql`json_remove(json_set(${chatIntegrations.config}, '$.relay', json(${relay})), '$.messagingEndpoint')`, updatedAt: new Date() })
      .where(and(installation, sql`json_extract(${chatIntegrations.config}, '$.messagingEndpoint') = ${config.messagingEndpoint}`)).run()
    if (!changesOf(result)) throw superseded
  }
  try {
    if (config.relay) {
      await updateIntegrationRelayVerification(config.relay, profile)
      await save(config.relay)
    } else {
      // The helper disables a newly minted endpoint if another connect wins the conditional write.
      await setUpIntegrationWebhooks(record, chatDefinitions.teams, save, profile)
    }
  } catch (err) {
    if (err !== superseded) throw err
  }
  const current = await db.select({ config: chatIntegrations.config }).from(chatIntegrations).where(installation).get()
  if (!current) throw superseded
  return teamsConfigSchema.parse(JSON.parse(current.config))
}
