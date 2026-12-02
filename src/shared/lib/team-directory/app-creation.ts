import { createHash } from 'node:crypto'
import { z } from 'zod'
import { compareAndSetRecord, deleteRecord, insertRecordIfAbsent, listStoredRecords, readRecord, serializeRecordValue } from '../app-records/records'
import { defineLease, digestKeyPart } from '../app-state'
import { provisionRequestSchema, type ProvisionRequest } from '../agent-integrations/setup-schema'
import { IntegrationSetupError } from '../agent-integrations/setup-types'
import { integrationRelayBindingSchema, type IntegrationRelayBinding } from '../agent-integrations/transport'
import { getAgentIntegration } from '../services/agent-integration-service'
import { openDirectoryCredentials, sealDirectoryCredentials } from './credentials'
import { getDirectoryConnection } from './store'
import { getDirectoryProvider } from './registry'
import type { ProvisioningOperation } from './types'

const creations = defineLease({ name: 'claim:directory-app-creation', ttlMs: 120_000 })
const sealed = z.string().min(1)
const checkpointSchema = z.object({
  request: provisionRequestSchema,
  relay: integrationRelayBindingSchema.optional(),
  providerRecord: z.record(z.string(), z.unknown()),
})

export interface AgentAppCreation {
  id: string
  request: ProvisionRequest
  relay?: IntegrationRelayBinding
  saveRelay(relay: IntegrationRelayBinding): Promise<void>
  operation: ProvisioningOperation
}

type Integration = NonNullable<Awaited<ReturnType<typeof getAgentIntegration>>>

function keyPrefix(agentSlug: string, provider: string, directoryId: string) {
  return 'agent-app-creation:' + digestKeyPart(JSON.stringify([agentSlug, provider, directoryId])) + ':'
}

/** Reopening setup, including on another machine, can recover the original request. */
export async function pendingAppRequest(agentSlug: string, provider: string, directoryId: string): Promise<string | undefined> {
  const prefix = keyPrefix(agentSlug, provider, directoryId)
  for (const record of await listStoredRecords(prefix)) {
    const id = z.uuid().safeParse(record.key.slice(prefix.length))
    if (id.success && !await getAgentIntegration(creationId(agentSlug, provider, directoryId, id.data))) return id.data
  }
}

/** A host-owned, reproducible UUID allows replay after a successful insert even after the checkpoint has gone. */
function creationId(agentSlug: string, provider: string, directoryId: string, requestId: string): string {
  const bytes = createHash('sha256').update(JSON.stringify([agentSlug, provider, directoryId, requestId])).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 0x80
  bytes[8] = (bytes[8] & 63) | 0x80
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

/**
 * Only one owner may advance a creation. Its original identity, relay and provider checkpoints
 * survive host restarts. The final integration id is bound to the agent, provider and directory.
 */
export async function withAgentAppCreation<T>(
  agentSlug: string, provider: string, request: ProvisionRequest | undefined,
  run: (creation?: AgentAppCreation) => Promise<T>, replay: (integration: Integration) => T,
): Promise<T> {
  if (!request?.requestId) return run()
  const id = creationId(agentSlug, provider, request.directoryId, request.requestId)
  const key = keyPrefix(agentSlug, provider, request.directoryId) + request.requestId
  const lease = await creations.acquire(creations.key(digestKeyPart(key)))
  if (!lease) throw new IntegrationSetupError('This app is already being created. Retry the same request in a moment.', 429)
  return creations.hold(lease, async holding => {
    const existing = await getAgentIntegration(id)
    if (existing) {
      await deleteRecord(key)
      return replay(existing)
    }
    let stored = await readRecord(key, sealed)
    if (!stored) {
      const directory = await getDirectoryConnection(request.directoryId)
      if (!directory || directory.provisioningStatus !== 'active' || getDirectoryProvider(directory.provider)?.provisioning?.integrationProvider !== provider) {
        throw new IntegrationSetupError('This team directory is not connected for app creation.')
      }
      const initial = checkpointSchema.parse({ request, providerRecord: {} })
      const value = await sealDirectoryCredentials('agent-app-creation', id, initial)
      await insertRecordIfAbsent(key, serializeRecordValue(key, value, sealed))
      stored = await readRecord(key, sealed)
    }
    if (!stored) throw new Error('App creation checkpoint disappeared')
    let revision = stored.revision
    let state = checkpointSchema.parse(await openDirectoryCredentials('agent-app-creation', id, stored.value))
    const save = async (change: Partial<typeof state>) => {
      const next = checkpointSchema.parse({ ...state, ...change })
      const value = await sealDirectoryCredentials('agent-app-creation', id, next)
      await holding.confirm({ minRemainingMs: 30_000 })
      if (!await compareAndSetRecord(key, revision, serializeRecordValue(key, value, sealed))) throw new Error('App creation changed concurrently. Retry the same request.')
      revision++
      state = next
    }
    await holding.confirm({ minRemainingMs: 30_000 })
    const result = await run({
      id, request: state.request, relay: state.relay,
      saveRelay: relay => save({ relay }),
      operation: { id, record: state.providerRecord, save: providerRecord => save({ providerRecord }) },
    })
    if (await getAgentIntegration(id)) await deleteRecord(key)
    return result
  })
}
