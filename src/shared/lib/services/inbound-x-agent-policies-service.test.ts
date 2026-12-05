// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { agentAcl, agents, user } from '@shared/lib/db/schema'
import type { AgentAvatar } from '@shared/lib/types/agent-avatar'
import { inboundXAgentPoliciesSchema } from '@shared/lib/types/inbound-x-agent-policies-schema'

let handle: TestDatabase
let authMode = true
let catalogAgents: Array<{ slug: string; name: string; avatar: AgentAvatar }> = []

vi.mock('@shared/lib/db', () => ({ get db() { return handle.db } }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => authMode }))
vi.mock('@shared/lib/config/settings', () => ({ getTeamBrain: vi.fn(async () => null) }))
vi.mock('@shared/lib/agent-actor', () => ({ agents: { list: async () => catalogAgents } }))

import {
  buildInboundXAgentPolicies,
  changeInboundPolicy,
  getInboundXAgentPolicies,
  INBOUND_WIDENS_NEEDS_BOTH,
} from './inbound-x-agent-policies-service'
import { agentInvokeDecision } from './x-agent/caller'
import { getPolicy, setPolicy } from './x-agent-policy-service'

const AVATAR = { color: 'tonal-blue', shape: 'circle' } as const
const agent = (slug: string) => ({ slug, name: slug.toUpperCase(), avatar: AVATAR })

beforeEach(async () => {
  handle = await createTestDatabase()
  authMode = true
  catalogAgents = []
})
afterEach(async () => { await handle.close() })

describe('buildInboundXAgentPolicies', () => {
  const base = {
    targetSlug: 'target',
    invokeDefault: 'review' as const,
    authMode: true,
    viewerUserId: 'viewer',
  }
  const owner = (userId: string, agentSlug: string) => ({ userId, agentSlug, role: 'owner' })

  it('lets an allow naming the target in whatever the owners\' role, and nothing else', () => {
    const { callers } = buildInboundXAgentPolicies({
      ...base,
      agents: ['target', 'named', 'all', 'hidden'].map(agent),
      policies: [
        { caller: 'named', target: 'target', operation: 'invoke', decision: 'allow' },
        { caller: 'all', target: null, operation: 'invoke', decision: 'allow' },
        { caller: 'all', target: null, operation: 'read', decision: 'allow' },
        { caller: 'hidden', target: null, operation: 'invoke', decision: 'allow' },
      ],
      aclRows: [owner('stranger', 'named'), owner('stranger', 'all'), owner('stranger', 'hidden'), { userId: 'viewer', agentSlug: 'all', role: 'viewer' }],
    })

    // Sorted by name; `hidden` is neither open to the viewer nor named, and its owners have no role here.
    expect(callers.map((c) => c.slug)).toEqual(['all', 'named'])
    const [all, named] = callers
    expect(named).toMatchObject({
      canAccess: false,
      invoke: { decision: 'allow', inherited: 'review', effective: 'allow', inheritedEffective: 'review' },
      read: { decision: 'default', effective: 'no-access', inheritedEffective: 'no-access' },
    })
    // Allowed for all agents, but no owner of it is a User of the target: it asks.
    expect(all).toMatchObject({
      canAccess: true,
      invoke: { decision: 'default', inherited: 'allow', effective: 'review', inheritedEffective: 'review' },
      read: { decision: 'default', inherited: 'allow', effective: 'no-access' },
    })
    expect(inboundXAgentPoliciesSchema.parse({ callers })).toEqual({ callers })
  })

  it('counts the allow for all agents and reading once an owner has the role', () => {
    const { callers } = buildInboundXAgentPolicies({
      ...base,
      agents: ['target', 'user-owned', 'viewer-owned'].map(agent),
      policies: ['user-owned', 'viewer-owned'].flatMap((caller) => [
        { caller, target: null, operation: 'invoke', decision: 'allow' as const },
        { caller, target: 'target', operation: 'read', decision: 'block' as const },
      ]),
      aclRows: [
        owner('u', 'user-owned'), { userId: 'u', agentSlug: 'target', role: 'user' },
        owner('v', 'viewer-owned'), { userId: 'v', agentSlug: 'target', role: 'viewer' },
      ],
    })
    expect(callers.map((c) => [c.slug, c.invoke.effective, c.read.effective, c.read.inheritedEffective])).toEqual([
      ['user-owned', 'allow', 'block', 'review'],
      ['viewer-owned', 'review', 'block', 'review'],
    ])
  })

  it('lists every other agent in non-auth mode, the policy alone deciding', () => {
    const { callers } = buildInboundXAgentPolicies({
      ...base,
      authMode: false,
      invokeDefault: 'allow',
      agents: ['target', 'b', 'a'].map(agent),
      policies: [{ caller: 'b', target: 'target', operation: 'invoke', decision: 'block' }],
      aclRows: [],
    })
    expect(callers.map((c) => [c.slug, c.canAccess, c.invoke.effective, c.read.effective])).toEqual([
      ['a', true, 'allow', 'review'],
      ['b', true, 'block', 'review'],
    ])
  })

  it('shows an admin every agent', () => {
    const { callers } = buildInboundXAgentPolicies({ ...base, viewerCanAccessAll: true, agents: ['target', 'x'].map(agent), policies: [], aclRows: [] })
    expect(callers.map((c) => [c.slug, c.canAccess])).toEqual([['x', true]])
  })
})

describe('getInboundXAgentPolicies', () => {
  const ROLES = [null, 'viewer', 'user'] as const
  const ROWS = [null, 'allow', 'review', 'block'] as const

  it('says for every policy and owner role what agentInvokeDecision decides', async () => {
    await handle.db.insert(user).values(['owner', 'viewer'].map((id) => ({ id, name: id, email: `${id}@example.test` }))).run()
    await handle.db.insert(agents).values({ slug: 'target', name: 'target', createdAt: new Date() }).run()
    const expected: Array<[string, string]> = []
    let n = 0
    for (const role of ROLES) {
      for (const named of ROWS) {
        for (const all of ROWS) {
          const slug = `caller-${n++}`
          catalogAgents.push(agent(slug))
          // Each caller has its own owner, whose role on the target is `role`.
          const ownerId = `owner-${slug}`
          await handle.db.insert(user).values({ id: ownerId, name: ownerId, email: `${ownerId}@example.test` }).run()
          await handle.db.insert(agents).values({ slug, name: slug, createdAt: new Date() }).run()
          await handle.db.insert(agentAcl).values({ id: `${ownerId}:${slug}`, userId: ownerId, agentSlug: slug, role: 'owner', createdAt: new Date() }).run()
          await handle.db.insert(agentAcl).values({ id: `viewer:${slug}`, userId: 'viewer', agentSlug: slug, role: 'viewer', createdAt: new Date() }).run()
          if (role) await handle.db.insert(agentAcl).values({ id: `${ownerId}:target`, userId: ownerId, agentSlug: 'target', role, createdAt: new Date() }).run()
          if (named) await setPolicy(slug, 'invoke', 'target', named)
          if (all) await setPolicy(slug, 'invoke', null, all)
          expected.push([slug, await agentInvokeDecision(slug, 'target')])
        }
      }
    }
    const { callers } = await getInboundXAgentPolicies('target', { authMode: true, viewerUserId: 'viewer' })
    const shown = new Map(callers.map((caller) => [caller.slug, caller.invoke.effective]))
    expect(expected.map(([slug]) => [slug, shown.get(slug)])).toEqual(expected)
  })
})

describe('changeInboundPolicy', () => {
  const change = (decision: 'allow' | 'review' | 'block' | 'default', usesCaller: boolean, operation: 'read' | 'invoke' = 'invoke') =>
    changeInboundPolicy('target', { callerSlug: 'caller', operation, decision }, usesCaller)
  const stored = async (operation: 'read' | 'invoke' = 'invoke') => (await getPolicy('caller', operation, 'target'))?.decision ?? null

  it('lets a User of the target alone narrow it: Review, Block, or removing an allow', async () => {
    await setPolicy('caller', 'invoke', 'target', 'allow')
    expect(await change('default', false)).toEqual({ ok: true, changed: true })
    expect(await stored()).toBeNull()
    expect(await change('default', false)).toEqual({ ok: true, changed: false })

    expect(await change('review', false, 'read')).toEqual({ ok: true, changed: true })
    expect(await stored('read')).toBe('review')
    expect(await change('block', false, 'read')).toEqual({ ok: true, changed: true })
    // A card is allowed only by someone with a role on both agents, so Review is narrowing even over a Block.
    expect(await change('review', false, 'read')).toEqual({ ok: true, changed: true })
    expect(await stored('read')).toBe('review')
  })

  it('needs a User role on the caller too to let it in further', async () => {
    const refused = { ok: false, status: 403, error: INBOUND_WIDENS_NEEDS_BOTH }
    expect(await change('allow', false)).toEqual(refused)
    expect(await stored()).toBeNull()

    await setPolicy('caller', 'invoke', 'target', 'block')
    expect(await change('default', false)).toEqual(refused)
    expect(await stored()).toBe('block')

    expect(await change('default', true)).toEqual({ ok: true, changed: true })
    expect(await stored()).toBeNull()
    expect(await change('allow', true)).toEqual({ ok: true, changed: true })
    expect(await stored()).toBe('allow')
  })
})
