import { z } from 'zod'
import { agentAvatarSchema } from './agent-avatar'

const decisionSchema = z.enum(['allow', 'review', 'block'])

/**
 * One operation of another agent on this one, as the "Who can call this agent"
 * tab shows and edits it.
 */
export const inboundOperationPolicySchema = z.object({
  /** The caller's row naming this agent; 'default' when it has none. */
  decision: z.union([decisionSchema, z.literal('default')]),
  /** What applies without that row: the caller's setting for all agents, else the default. */
  inherited: decisionSchema,
  /**
   * What a call gets today. 'no-access' for a read whose caller's owners have
   * no role on this agent: it is refused before any policy is read.
   */
  effective: z.union([decisionSchema, z.literal('no-access')]),
  /** What `effective` would be without the row naming this agent. */
  inheritedEffective: z.union([decisionSchema, z.literal('no-access')]),
})
export type InboundOperationPolicy = z.infer<typeof inboundOperationPolicySchema>

export const inboundPolicyCallerSchema = z.object({
  slug: z.string(),
  displaySlug: z.string(),
  name: z.string(),
  avatar: agentAvatarSchema.nullish(),
  /** Whether the viewer can open the caller agent. */
  canAccess: z.boolean(),
  read: inboundOperationPolicySchema,
  invoke: inboundOperationPolicySchema,
})
export type InboundPolicyCaller = z.infer<typeof inboundPolicyCallerSchema>

export const inboundXAgentPoliciesSchema = z.object({ callers: z.array(inboundPolicyCallerSchema) })
export type InboundXAgentPolicies = z.infer<typeof inboundXAgentPoliciesSchema>

/** A change to one operation of one caller on this agent. */
export const inboundPolicyChangeSchema = z.object({
  callerSlug: z.string().min(1),
  operation: z.enum(['read', 'invoke']),
  decision: z.union([decisionSchema, z.literal('default')]),
})
export type InboundPolicyChange = z.infer<typeof inboundPolicyChangeSchema>
