import { z } from 'zod'

const id = z.uuid().toLowerCase()

/** Host-owned binding established from the customer's Graph directory. */
export const factoryIdentitySchema = z.object({
  blueprintId: id,
  agentUserId: id,
  agentClientId: id,
  agentPrincipalId: id,
  tenantId: id,
})
export type FactoryIdentity = z.infer<typeof factoryIdentitySchema>

/** The Teams SDK wire shape, including the blueprint and instance that issued it. */
export const factoryRecipientSchema = z.object({
  agenticAppBlueprintId: id,
  agenticAppId: id,
  agenticUserId: id,
  tenantId: id.optional(),
})

export const factoryLifecycleSchema = z.object({
  type: z.literal('event'),
  name: z.literal('agentLifecycle'),
  valueType: z.enum(['AgenticUserDisabled', 'AgenticUserDeleted', 'AgenticUserEnabled', 'AgenticUserUndeleted',
    'AgenticUserIdentityCreated', 'AgenticUserIdentityUpdated', 'AgenticUserManagerUpdated', 'AgenticUserWorkloadOnboardingUpdated']),
  value: z.object({
    tenantId: id,
    agenticUserId: id,
    agentIdentityBlueprintId: id,
    agenticAppInstanceId: id.optional(),
    version: z.number().int().nonnegative().optional(),
    manager: z.object({ userId: id.optional(), managerId: id.optional() }).optional(),
    workloadName: z.string().optional(), workloadOnboardingState: z.string().optional(),
  }),
})
export type FactoryLifecycle = z.infer<typeof factoryLifecycleSchema>

export const factoryStateSchema = z.object({
  availability: z.enum(['enabled', 'disabled', 'deleted']).default('enabled'),
  onboarding: z.string().optional(),
  managerId: id.optional(),
  availabilityVersion: z.number().int().nonnegative().optional(),
  onboardingVersion: z.number().int().nonnegative().optional(),
  managerVersion: z.number().int().nonnegative().optional(),
})
export type FactoryState = z.output<typeof factoryStateSchema>
