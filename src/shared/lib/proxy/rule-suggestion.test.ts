// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import type { AppDatabase } from '@shared/lib/db/drivers/types'
import { mcpAuditLog, proxyAuditLog } from '@shared/lib/db/schema'
import type { AgentPreferences } from '@shared/lib/types/agent-preferences'
import { ruleProposalSchema } from './rules/proposal-schema'

let testDb: AppDatabase
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const actor = vi.hoisted(() => ({
  prefs: {} as AgentPreferences,
  submitted: [] as string[],
  delivered: [] as Array<{ sessionId: string; content: string; cancelAwaiting?: boolean }>,
  deliverFails: false,
  /** Reviews already decided: a second allow of one finds it settled. */
  settled: new Set<string>(),
}))
vi.mock('@shared/lib/agent-actor', () => ({
  agents: {
    require: async () => ({
      config: { get: async () => actor.prefs },
      inputs: {
        reviews: {
          submit: async (id: string) => {
            actor.submitted.push(id)
            if (actor.settled.has(id)) return false
            actor.settled.add(id)
            return true
          },
        },
      },
      messages: {
        deliver: async (request: { sessionId: string; content: string }) => {
          if (actor.deliverFails) throw new Error('container gone')
          actor.delivered.push(request)
          return { status: 'sent', queued: true }
        },
      },
    }),
  },
  updateConfigDoc: async (_config: unknown, _id: string, mutate: (current: AgentPreferences) => AgentPreferences) => {
    actor.prefs = mutate(actor.prefs)
  },
  ConfigDocError: class extends Error {},
}))
vi.mock('./rules/service', () => ({ loadTargetContext: async () => ({ name: 'me@acme.com' }) }))

const { allowWithRule, repeatOf } = await import('./rule-suggestion')

const AGENT = 'rule-suggestion-agent'
const DAY = 24 * 60 * 60 * 1000
const MODIFY = 'POST /gmail/v1/users/*/messages/*/modify'
const MUTE_KEY = `acct-1 ${MODIFY}`

let handle: TestDatabase
beforeEach(async () => {
  handle = await createTestDatabase()
  testDb = handle.db
  actor.prefs = {}
  actor.submitted = []
  actor.delivered = []
  actor.deliverFails = false
  actor.settled = new Set()
})
afterEach(() => handle.close())

type Row = { id: string; path: string; ageMs: number; accountId?: string; decision?: string }
async function approved(rows: Row[]) {
  await handle.db.insert(proxyAuditLog).values(rows.map(({ id, path, ageMs, accountId, decision }) => ({
    id, agentSlug: AGENT, accountId: accountId ?? 'acct-1', toolkit: 'gmail', targetHost: 'gmail.googleapis.com',
    targetPath: path, method: 'POST', policyDecision: decision ?? 'approved_by_user', createdAt: new Date(Date.now() - ageMs),
  }))).run()
}
const modify = (id: string, more: Partial<Row> = {}): Row =>
  ({ id, path: `gmail/v1/users/me/messages/${id}/modify`, ageMs: DAY, ...more })

const raised = { kind: 'api' as const, accountId: 'acct-1', endpoint: MODIFY, callerSessionId: 'session-1' }

const review = {
  id: 'review-1', sessionId: 'session-1', agentSlug: AGENT, accountId: 'acct-1', reviewType: 'api' as const,
  toolkit: 'gmail', method: 'POST', targetPath: 'gmail/v1/users/me/messages/m3/modify',
  matchedScopes: ['gmail.modify'], scopeDescriptions: {}, endpointDescription: 'Modifies the labels on the specified message.',
  repeat: { count: 2, endpoint: MODIFY },
}

describe('repeatOf', () => {
  it('counts this week\'s approvals of the same endpoint, whatever ids their paths carry', async () => {
    await approved([
      modify('m1'), modify('m2', { ageMs: 2 * DAY }),
      modify('old', { ageMs: 8 * DAY }),
      modify('elsewhere', { accountId: 'acct-2' }),
      modify('denied', { decision: 'denied_by_user' }),
      modify('timed-out', { decision: 'review_timeout' }),
      { id: 'other', path: 'gmail/v1/users/me/drafts/send', ageMs: DAY },
    ])
    expect(await repeatOf(AGENT, raised)).toEqual({ count: 2, endpoint: MODIFY })
  })

  it('counts an MCP tool\'s approvals on its own server', async () => {
    const call = (id: string, remoteMcpId: string, tool: string) => ({
      id, agentSlug: AGENT, remoteMcpId, remoteMcpName: 'Payments', method: 'tools/call', requestPath: `tools/call/${tool}`,
      policyDecision: 'approved_by_user', matchedTool: tool, createdAt: new Date(Date.now() - DAY),
    })
    await handle.db.insert(mcpAuditLog).values([
      call('a', 'mcp-1', 'refund'), call('b', 'mcp-1', 'refund'), call('c', 'mcp-1', 'charge'), call('d', 'mcp-2', 'refund'),
    ]).run()
    expect(await repeatOf(AGENT, { kind: 'mcp', accountId: 'mcp-1', endpoint: 'refund', callerSessionId: 'session-1' }))
      .toEqual({ count: 2, endpoint: 'refund' })
  })

  it('needs 2 earlier approvals', async () => {
    await approved([modify('m1')])
    expect(await repeatOf(AGENT, raised)).toBeUndefined()
  })

  it('offers nothing for a week after a mute', async () => {
    await approved([modify('m1'), modify('m2')])
    actor.prefs = { mutedRuleSuggestions: { [MUTE_KEY]: Date.now() - 6 * DAY } }
    expect(await repeatOf(AGENT, raised)).toBeUndefined()
    actor.prefs = { mutedRuleSuggestions: { [MUTE_KEY]: Date.now() - 8 * DAY } }
    expect(await repeatOf(AGENT, raised)).toEqual({ count: 2, endpoint: MODIFY })
  })
})

describe('allowWithRule', () => {
  it('allows, claims the mute, and sends the session one hidden rule request', async () => {
    await approved([modify('m1'), modify('m3'), modify('m3-again', { path: 'gmail/v1/users/me/messages/m3/modify' })])
    expect(await allowWithRule(AGENT, review)).toBe('allowed')
    expect(actor.submitted).toEqual(['review-1'])
    expect(actor.prefs.mutedRuleSuggestions?.[MUTE_KEY]).toBeDefined()
    expect(actor.delivered).toHaveLength(1)
    const [note] = actor.delivered
    expect(note.sessionId).toBe('session-1')
    expect(note.cancelAwaiting).toBeUndefined()
    expect(note.content.startsWith('[SYSTEM] Create a proxy rule for the connected account "me@acme.com"')).toBe(true)
    expect(note.content).toContain('so cover only what I approved')
    expect(note.content).toContain('> 3× POST /gmail/v1/users/me/messages/m3/modify\n> 1× POST /gmail/v1/users/me/messages/m1/modify')
    expect(note.content).toContain('It should apply to only your requests. Check the rules it already has first.')
  })

  it('sends one note: a click on a muted suggestion is a plain allow, and one on a settled review finds it gone', async () => {
    expect(await allowWithRule(AGENT, review)).toBe('allowed')
    expect(await allowWithRule(AGENT, { ...review, id: 'review-2' })).toBe('allowed')
    expect(await allowWithRule(AGENT, review)).toBe('not_found')
    expect(actor.submitted).toEqual(['review-1', 'review-2', 'review-1'])
    expect(actor.delivered).toHaveLength(1)
  })

  it('claims over a mute older than a week and sends a note', async () => {
    actor.prefs = { mutedRuleSuggestions: { [MUTE_KEY]: Date.now() - 8 * DAY } }
    expect(await allowWithRule(AGENT, review)).toBe('allowed')
    expect(actor.delivered).toHaveLength(1)
  })

  it('removes the mute when the note cannot be delivered', async () => {
    actor.deliverFails = true
    await expect(allowWithRule(AGENT, review)).rejects.toThrow('container gone')
    expect(actor.submitted).toEqual(['review-1'])
    expect(actor.prefs.mutedRuleSuggestions?.[MUTE_KEY]).toBeUndefined()
  })

  it('refuses a rule proposal carrying repeat, leaving it unsettled', async () => {
    const ruleProposal = ruleProposalSchema.parse({
      ruleKind: 'api', targetId: 'acct-1', targetName: 'me@acme.com', appliesTo: 'agent', description: 'd',
      restatement: 'r', patterns: [], code: '', tests: [], coverage: [], warnings: [],
    })
    expect(await allowWithRule(AGENT, { ...review, ruleProposal })).toBe('not_offered')
    expect(actor.submitted).toEqual([])
  })
})
