import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db'
import { changesOf } from '../db/batch'
import { chatIntegrations } from '../db/schema'
import { factoryStateSchema, type FactoryIdentity, type FactoryLifecycle, type FactoryState } from './teams-factory-schema'

export function updateFactoryState(state: FactoryState, event: FactoryLifecycle): FactoryState {
  const { version } = event.value
  const fresh = (previous?: number) => previous === undefined || (version !== undefined && version > previous)
  switch (event.valueType) {
    case 'AgenticUserWorkloadOnboardingUpdated':
      if (event.value.workloadName?.toLowerCase() !== 'teams' || !event.value.workloadOnboardingState || !fresh(state.onboardingVersion)) return state
      return { ...state, onboarding: event.value.workloadOnboardingState.toLowerCase(), onboardingVersion: version }
    case 'AgenticUserManagerUpdated':
    case 'AgenticUserIdentityCreated': {
      const managerId = event.value.manager?.managerId ?? event.value.manager?.userId
      return managerId && fresh(state.managerVersion) ? { ...state, managerId, managerVersion: version } : state
    }
    case 'AgenticUserDisabled':
    case 'AgenticUserDeleted':
    case 'AgenticUserEnabled':
    case 'AgenticUserUndeleted': {
      if (!fresh(state.availabilityVersion)) return state
      // Only an explicit undelete restores a deleted identity, and a duplicate
      // enable without a version must not resurrect a versioned disable.
      if (state.availability === 'deleted' && event.valueType !== 'AgenticUserUndeleted') return state
      const availability = event.valueType === 'AgenticUserDeleted' ? 'deleted'
        : event.valueType === 'AgenticUserDisabled' ? 'disabled' : 'enabled'
      return { ...state, availability, availabilityVersion: version }
    }
    default: return state
  }
}

export function canMessageAsFactory(state: FactoryState) {
  return state.availability === 'enabled' && state.onboarding === 'succeeded'
}

const installationState = z.object({ factoryState: factoryStateSchema.optional() })

export class TeamsFactoryInstance {
  constructor(private readonly installationId: string, private readonly identity: FactoryIdentity) {}

  private row() {
    return and(eq(chatIntegrations.id, this.installationId), eq(chatIntegrations.provider, 'teams'),
      sql`json_extract(${chatIntegrations.config}, '$.factory.agentUserId') = ${this.identity.agentUserId}
        and json_extract(${chatIntegrations.config}, '$.factory.tenantId') = ${this.identity.tenantId}
        and json_extract(${chatIntegrations.config}, '$.factory.blueprintId') = ${this.identity.blueprintId}
        and json_extract(${chatIntegrations.config}, '$.factory.agentClientId') = ${this.identity.agentClientId}`)
  }

  private async read() {
    const row = await db.select({ config: chatIntegrations.config }).from(chatIntegrations).where(this.row()).get()
    if (!row) throw new Error('This Teams agent identity is no longer connected.')
    try {
      const state = installationState.parse(JSON.parse(row.config)).factoryState ?? factoryStateSchema.parse({})
      return { config: row.config, state }
    } catch { throw new Error('The saved Teams agent state could not be read.') }
  }

  async assertCanSend() {
    if (!canMessageAsFactory((await this.read()).state)) throw new Error('Microsoft has not enabled this agent for Teams messaging.')
  }

  async inboundStatus() {
    const { state } = await this.read()
    if (state.availability !== 'enabled') return 'rejected' as const
    if (state.onboarding !== 'succeeded') return 'retry' as const
  }

  async lifecycle(event: FactoryLifecycle) {
    const { tenantId, agenticUserId, agentIdentityBlueprintId } = event.value
    if (tenantId !== this.identity.tenantId || agenticUserId !== this.identity.agentUserId ||
      agentIdentityBlueprintId !== this.identity.blueprintId) return false
    await this.update(state => updateFactoryState(state, event))
    return true
  }

  private async update(change: (state: FactoryState) => FactoryState) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { config, state } = await this.read()
      const next = change(state)
      if (next === state) return
      const serialized = JSON.stringify(factoryStateSchema.parse(next))
      const workload = next.availability !== 'enabled' ? next.availability : canMessageAsFactory(next) ? 'enabled' : 'onboarding'
      const result = await db.update(chatIntegrations)
        .set({ config: sql`json_set(${chatIntegrations.config}, '$.factoryState', json(${serialized}), '$.provisionedApp.workloadStatus', ${workload})`, updatedAt: new Date() })
        .where(and(this.row(), eq(chatIntegrations.config, config))).run()
      if (changesOf(result)) return
    }
    throw new Error('The Teams agent changed while Microsoft was updating it. Retry the activity.')
  }
}
