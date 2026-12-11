/**
 * "Who can call this agent": every other agent's read and invoke policy on one
 * target, as each applies today, and the changes the target's side may make.
 *
 * What a call gets is decided where it is made (agentInvokeDecision for
 * invoke; the owners' viewer role, then the policy, for read). This module
 * reads the same rows and says the same thing, so the tab shows what a call
 * would get.
 */
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { agents as catalog } from '@shared/lib/agent-actor'
import { db } from '@shared/lib/db'
import { agentAcl, xAgentPolicies } from '@shared/lib/db/schema'
import { hasMinRole, type AgentRole } from '@shared/lib/types/agent'
import type { AgentAvatar } from '@shared/lib/types/agent-avatar'
import type {
  InboundOperationPolicy,
  InboundPolicyCaller,
  InboundPolicyChange,
  InboundXAgentPolicies,
} from '@shared/lib/types/inbound-x-agent-policies-schema'
import { displaySlug } from '@shared/lib/utils/file-storage'
import {
  decisionWithoutPolicy,
  deletePolicy,
  deleteTargetGrant,
  getPolicy,
  setPolicy,
  type XAgentDecision,
} from './x-agent-policy-service'

export interface InboundPoliciesViewer {
  authMode: boolean
  viewerUserId?: string
  /** A platform admin can open every agent. */
  viewerCanAccessAll?: boolean
}

interface CallerAgent { slug: string; name: string; avatar?: AgentAvatar | null }
interface PolicyRow { caller: string; target: string | null; operation: string; decision: XAgentDecision }
interface AclRow { agentSlug: string; userId: string; role: string }

interface BuildInput extends InboundPoliciesViewer {
  targetSlug: string
  agents: CallerAgent[]
  /** The read and invoke rows naming the target, and every row for all agents. */
  policies: PolicyRow[]
  /** Auth mode: the ACL rows of every agent. */
  aclRows: AclRow[]
  /** What invoking the target comes to with no row (the Team Brain default). */
  invokeDefault: XAgentDecision
}

/**
 * The tab's rows, without I/O. A caller is listed when the viewer can open it,
 * when it has a row naming the target, or when an owner of it has a role on
 * the target (its settings for all agents reach it then); in non-auth mode,
 * every other agent.
 */
export function buildInboundXAgentPolicies({
  targetSlug, agents, policies, aclRows, invokeDefault, authMode, viewerUserId, viewerCanAccessAll = false,
}: BuildInput): InboundXAgentPolicies {
  const rowsByCaller = Map.groupBy(policies, (row) => row.caller)
  const targetRoles = new Map(aclRows.filter((row) => row.agentSlug === targetSlug).map((row) => [row.userId, row.role as AgentRole]))
  const ownersByAgent = Map.groupBy(aclRows.filter((row) => row.role === 'owner'), (row) => row.agentSlug)
  const viewerAgents = new Set(aclRows.filter((row) => row.userId === viewerUserId).map((row) => row.agentSlug))

  const callers = agents.flatMap<InboundPolicyCaller>((agent) => {
    if (agent.slug === targetSlug) return []
    const rows = rowsByCaller.get(agent.slug) ?? []
    const row = (operation: 'read' | 'invoke', target: string | null) =>
      rows.find((r) => r.operation === operation && r.target === target)?.decision ?? null
    const owners = (ownersByAgent.get(agent.slug) ?? []).map((row) => targetRoles.get(row.userId) ?? null)
    const ownersAre = (role: AgentRole) => !authMode || owners.some((r) => r !== null && hasMinRole(r, role))
    const canAccess = !authMode || viewerCanAccessAll || viewerAgents.has(agent.slug)

    // Invoke: an allow naming the target stands alone; any other allow needs
    // an owner of the caller who is a User of the target, or the call asks.
    const invokeRow = row('invoke', targetSlug)
    const invokeInherited = row('invoke', null) ?? invokeDefault
    const invokeInheritedEffective = invokeInherited === 'allow' && !ownersAre('user') ? 'review' : invokeInherited
    const invoke: InboundOperationPolicy = {
      decision: invokeRow ?? 'default',
      inherited: invokeInherited,
      effective: invokeRow ?? invokeInheritedEffective,
      inheritedEffective: invokeInheritedEffective,
    }

    // Read: refused before any policy without an owner of the caller who can view the target.
    const readRow = row('read', targetSlug)
    const readInherited = row('read', null) ?? 'review'
    const readsAtAll = ownersAre('viewer')
    const read: InboundOperationPolicy = {
      decision: readRow ?? 'default',
      inherited: readInherited,
      effective: readsAtAll ? readRow ?? readInherited : 'no-access',
      inheritedEffective: readsAtAll ? readInherited : 'no-access',
    }

    if (authMode && !canAccess && !invokeRow && !readRow && !readsAtAll) return []
    return [{ slug: agent.slug, displaySlug: displaySlug(agent.name, agent.slug), name: agent.name, avatar: agent.avatar ?? null, canAccess, read, invoke }]
  })
  return { callers: callers.sort((a, b) => a.name.localeCompare(b.name)) }
}

/** The read and invoke rows naming the target, and every row for all agents. */
async function policiesReaching(targetSlug: string): Promise<PolicyRow[]> {
  return db.select({
    caller: xAgentPolicies.callerAgentSlug,
    target: xAgentPolicies.targetAgentSlug,
    operation: xAgentPolicies.operation,
    decision: xAgentPolicies.decision,
  }).from(xAgentPolicies).where(and(
    inArray(xAgentPolicies.operation, ['read', 'invoke']),
    or(eq(xAgentPolicies.targetAgentSlug, targetSlug), isNull(xAgentPolicies.targetAgentSlug)),
  )).all()
}

async function allAclRows(): Promise<AclRow[]> {
  return db.select({ agentSlug: agentAcl.agentSlug, userId: agentAcl.userId, role: agentAcl.role }).from(agentAcl).all()
}

/** The tab's rows for one target. Read together: the agents, the policies, the ACL in auth mode, and the Team Brain default. */
export async function getInboundXAgentPolicies(targetSlug: string, viewer: InboundPoliciesViewer): Promise<InboundXAgentPolicies> {
  const [agents, policies, invokeDefault, aclRows] = await Promise.all([
    catalog.list(),
    policiesReaching(targetSlug),
    decisionWithoutPolicy('invoke', targetSlug),
    viewer.authMode ? allAclRows() : Promise.resolve([]),
  ])
  return buildInboundXAgentPolicies({ targetSlug, agents, policies, aclRows, invokeDefault, ...viewer })
}

export const INBOUND_WIDENS_NEEDS_BOTH = 'Only a User or Owner of both agents can let this agent in further.'

export type InboundChangeResult = { ok: true; changed: boolean } | { ok: false; status: 403; error: string }

/**
 * One caller's policy on the target, changed from the target's side.
 *
 * Narrowing needs a User role on the target alone: Block; Review, since a card
 * is allowed only by someone with a role on both agents; and removing an allow
 * that names the target, which deletes only an allow, so it cannot take away
 * a Review or Block written meanwhile. What can widen it (Allow, or removing a
 * Review or Block) needs a User role on the caller too (`usesCaller`), as
 * every other way of saving a policy does.
 */
export async function changeInboundPolicy(
  targetSlug: string,
  { callerSlug, operation, decision }: InboundPolicyChange,
  usesCaller: boolean,
): Promise<InboundChangeResult> {
  if (decision === 'default') {
    if (usesCaller) return { ok: true, changed: (await deletePolicy(callerSlug, operation, targetSlug)) > 0 }
    if (await deleteTargetGrant(callerSlug, operation, targetSlug)) return { ok: true, changed: true }
    // Nothing allowed to remove: a Review or Block stays unless both sides agree.
    if (await getPolicy(callerSlug, operation, targetSlug)) return { ok: false, status: 403, error: INBOUND_WIDENS_NEEDS_BOTH }
    return { ok: true, changed: false }
  }
  if (decision === 'allow' && !usesCaller) return { ok: false, status: 403, error: INBOUND_WIDENS_NEEDS_BOTH }
  const saved = await setPolicy(callerSlug, operation, targetSlug, decision)
  return { ok: true, changed: saved.previousDecision !== decision }
}
