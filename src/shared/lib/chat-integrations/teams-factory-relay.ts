import { z } from 'zod'
import { getWebhookRelay, type RelayAcceptResult, type RelayConsumerHandle, type RelayEvent } from '../webhook-relay'
import { webhookEnvelopeSchema } from '../services/webhook-endpoint-schema'
import type { IntegrationRelayAttachment, IntegrationRelayBinding } from '../agent-integrations/transport'
import { factoryLifecycleSchema, factoryRecipientSchema, type FactoryIdentity } from './teams-factory-schema'

type Receiver = { identity: FactoryIdentity; accept(raw: unknown): Promise<RelayAcceptResult> }
type Group = { handle: RelayConsumerHandle; instances: Map<string, Receiver>; tenantId: string; blueprintId: string }
const id = z.uuid().toLowerCase()
const addressed = z.object({
  recipient: factoryRecipientSchema,
  conversation: z.object({ tenantId: id.optional() }).optional(),
  channelData: z.object({ tenant: z.object({ id }).optional() }).optional(),
})

/** A message and a lifecycle event name their destination in different parts of the activity. */
export function factoryAddress(raw: unknown) {
  const lifecycle = factoryLifecycleSchema.safeParse(raw)
  if (lifecycle.success) {
    const { tenantId, agentIdentityBlueprintId: blueprintId, agenticUserId: agentUserId } = lifecycle.data.value
    return { tenantId, blueprintId, agentUserId, agentClientId: undefined }
  }
  const activity = addressed.safeParse(raw)
  if (!activity.success) return
  const { recipient, conversation, channelData } = activity.data
  const tenants = [recipient.tenantId, conversation?.tenantId, channelData?.tenant?.id].filter(t => t !== undefined)
  if (!tenants.length || !tenants.every(t => t === tenants[0])) return
  return { tenantId: tenants[0], blueprintId: recipient.agenticAppBlueprintId, agentUserId: recipient.agenticUserId, agentClientId: recipient.agenticAppId }
}

/** One in-process receiver per blueprint endpoint, many independently reconnecting agents (like Email's mailboxes). */
export class TeamsFactoryRelays {
  private readonly groups = new Map<string, Group>()

  constructor(private readonly relay: () => Pick<ReturnType<typeof getWebhookRelay>, 'register'> = getWebhookRelay) {}

  attach(binding: IntegrationRelayBinding, receiver: Receiver): IntegrationRelayAttachment {
    const { endpointId } = binding
    const { agentUserId, blueprintId, tenantId } = receiver.identity
    let group = this.groups.get(endpointId)
    if (!group) {
      const instances = new Map<string, Receiver>()
      const handle = this.relay().register({ id: 'teams-factory:' + endpointId, scope: binding.scope, endpointIds: [endpointId],
        accept: async events => {
          const results = new Map<string, RelayAcceptResult>()
          for (const event of events) {
            results.set(event.id, await this.accept(event, endpointId, tenantId, blueprintId, instances))
          }
          return results
        },
      })
      group = { instances, handle, tenantId, blueprintId }
      this.groups.set(endpointId, group)
    }
    if (group.tenantId !== tenantId || group.blueprintId !== blueprintId) throw new Error('A shared Teams endpoint belongs to one blueprint in one tenant.')
    group.instances.set(agentUserId, receiver)
    group.handle.retryNow()
    const current = () => group.instances.get(agentUserId) === receiver
    return { isAttached: current, detach: () => {
      if (!current()) return
      group.instances.delete(agentUserId)
      if (!group.instances.size) {
        group.handle.dispose()
        this.groups.delete(endpointId)
      }
    } }
  }

  private async accept(event: RelayEvent, endpointId: string, tenantId: string, blueprintId: string, instances: Map<string, Receiver>): Promise<RelayAcceptResult> {
    const envelope = webhookEnvelopeSchema.safeParse(event.payload)
    if (event.endpointId !== endpointId || !envelope.success || envelope.data.kind !== 'event' ||
      !envelope.data.verified || envelope.data.verification_algorithm !== 'microsoft-teams' || !envelope.data.body) return 'discard'
    let raw: unknown
    try {
      raw = JSON.parse(Buffer.from(envelope.data.body, envelope.data.body_encoding === 'base64' ? 'base64' : 'utf8').toString('utf8'))
    } catch { return 'discard' }
    const address = factoryAddress(raw)
    if (!address || address.tenantId !== tenantId || address.blueprintId !== blueprintId) return 'discard'
    // Teams can send onboarding before Graph has returned the Agentic User ID to the provisioning operation.
    const receiver = instances.get(address.agentUserId)
    if (!receiver) return 'retry'
    if (address.agentClientId && address.agentClientId !== receiver.identity.agentClientId) return 'discard'
    return receiver.accept(raw)
  }
}

// A relay handle is a live connection. Keep the receiver with the handle across host reloads.
const host = globalThis as typeof globalThis & { teamsFactoryRelays?: TeamsFactoryRelays }
export const teamsFactoryRelays = host.teamsFactoryRelays ??= new TeamsFactoryRelays()
