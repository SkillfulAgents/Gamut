import { z } from 'zod'
import { IntegrationPolicyError } from '../agent-integrations/errors'
import { App } from '@microsoft/teams.apps/dist/index.js'
import { PUBLIC } from '@microsoft/teams.api/dist/index.js'
import { compareAndSetRecord, insertRecordIfAbsent, readRecord, serializeRecordValue } from '../app-records/records'
import { openDirectoryCredentials, sealDirectoryCredentials } from '../team-directory/credentials'
import { integrationRelayBindingSchema } from '../agent-integrations/transport'
import { disableIntegrationRelay, provisionIntegrationRelay } from '../agent-integrations/relay-transport'
import type { FactoryIdentity } from './teams-factory-schema'
import { teamsSdkLogger } from './teams-sdk-logger'

export const blueprintCredentialSchema = z.union([
  z.strictObject({ managedIdentityClientId: z.uuid().toLowerCase() }),
  z.strictObject({ clientSecret: z.string().min(1) }),
])
type BlueprintCredential = z.infer<typeof blueprintCredentialSchema>
const keySchema = z.object({ tenantId: z.uuid().toLowerCase(), blueprintId: z.uuid().toLowerCase() })
type BlueprintKey = z.infer<typeof keySchema>
const recordSchema = z.object({ credential: z.string(), relay: integrationRelayBindingSchema, readSharedFiles: z.boolean().default(false) })
const keyFor = ({ tenantId, blueprintId }: BlueprintKey) => 'teams-factory:' + tenantId + ':' + blueprintId

/** The blueprint owns its credential and its one public callback. Individual agents retain only their immutable addresses. */
export async function configureBlueprint(input: BlueprintKey, runtime: BlueprintCredential, readSharedFiles: boolean) {
  const key = keySchema.parse(input)
  const { tenantId, blueprintId } = key
  const recordKey = keyFor(key)
  const credential = await sealDirectoryCredentials(recordKey, tenantId, blueprintCredentialSchema.parse(runtime))
  for (let i = 0; i < 8; i++) {
    const existing = await readRecord(recordKey, recordSchema)
    if (existing) {
      const value = serializeRecordValue(recordKey, { ...existing.value, credential, readSharedFiles }, recordSchema)
      if (await compareAndSetRecord(recordKey, existing.revision, value)) return existing.value.relay
      continue
    }
    const relay = { ...await provisionIntegrationRelay('Microsoft Teams Agent Factory', undefined,
      { algorithm: 'microsoft-teams', app_id: blueprintId, tenant_id: tenantId, identity: 'agent-factory' }), managedBy: 'directory' as const }
    const value = serializeRecordValue(recordKey, { credential, relay, readSharedFiles }, recordSchema)
    let committed = false
    try {
      committed = await insertRecordIfAbsent(recordKey, value)
      if (committed) return relay
    } finally {
      if (!committed) await disableIntegrationRelay(relay)
    }
  }
  throw new Error('The Agent Factory configuration changed. Try saving again.')
}

export async function factoryRelay(key: BlueprintKey) {
  const record = await readRecord(keyFor(keySchema.parse(key)), recordSchema)
  if (!record) throw new Error('Configure this blueprint under Settings → Team Directory → Agent apps.')
  return record.value.relay
}

async function blueprintApp(key: BlueprintKey, sealed: string) {
  const credential = blueprintCredentialSchema.parse(await openDirectoryCredentials(keyFor(key), key.tenantId, sealed))
  return new App({ ...credential, clientId: key.blueprintId, tenantId: key.tenantId,
    cloud: PUBLIC, logger: teamsSdkLogger, client: { logger: teamsSdkLogger },
  })
}

/** Profile management is the blueprint's own app-only authority over its children, never an inherited agent permission. */
export async function factoryManagementToken(key: BlueprintKey) {
  const row = await readRecord(keyFor(keySchema.parse(key)), recordSchema)
  if (!row) throw new Error('The Agent Factory blueprint is no longer connected.')
  const app = await blueprintApp(key, row.value.credential)
  const token = await app.tokenProvider.getAppToken(PUBLIC.graphScope, key.tenantId)
  if (!token) throw new Error('Microsoft did not issue a management token for this blueprint.')
  return token.toString()
}

/** The SDK caches its grants. Bind a provider to one agent so concurrent calls cannot reuse a sibling's sender. */
export class TeamsFactorySender {
  private active?: { revision: number; app: App }
  constructor(private readonly identity: FactoryIdentity) {}

  async token(purpose: 'messages' | 'files' = 'messages') {
    const id = this.identity
    const recordKey = keyFor(id)
    const row = await readRecord(recordKey, recordSchema)
    if (!row) throw new Error('The Agent Factory credentials for this blueprint are unavailable.')
    if (purpose === 'files' && !row.value.readSharedFiles) {
      throw new IntegrationPolicyError('Reading shared documents is off for this Agent Factory. A workspace admin can enable Read files shared in Teams under Settings → Team Directory → Agent apps.')
    }
    if (!this.active || this.active.revision !== row.revision) {
      this.active = { revision: row.revision, app: await blueprintApp(id, row.value.credential) }
    }
    const scope = purpose === 'files' ? 'https://graph.microsoft.com/Files.Read.All' : undefined
    try {
      const token = await this.active.app.tokenProvider.getAgenticUserToken(scope, id.agentClientId, id.agentUserId, id.tenantId)
      if (!token) throw new Error('Microsoft did not return an Agentic User token.')
      return token.toString()
    } catch (error) {
      if (purpose === 'files') {
        throw new IntegrationPolicyError('Microsoft could not issue a file-access token for this agent. A directory admin can check the blueprint’s delegated Files.Read.All grant and matching enumerated inheritance.')
      }
      throw error
    }
  }
}
