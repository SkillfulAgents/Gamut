/**
 * "Allow and let the agent draft a rule": a review card for a request the
 * person keeps approving offers to have the agent draft a rule for requests
 * like it.
 *
 * Requests are "like" each other when they are the same catalog endpoint
 * (`METHOD pathPattern`, see `matchScopes`) on the same account, or the same
 * tool on the same MCP server. Past approvals are the audit log's
 * `approved_by_user` rows, matched again as the card is raised. The offer is
 * hidden for a week once a rule has been asked for.
 */
import { randomUUID } from 'crypto'
import { and, eq, gte } from 'drizzle-orm'
import { agents } from '@shared/lib/agent-actor'
import { db } from '@shared/lib/db'
import { mcpAuditLog, proxyAuditLog } from '@shared/lib/db/schema'
import {
  muteRuleSuggestion,
  readStoredAgentPreferences,
  unmuteRuleSuggestion,
} from '@shared/lib/services/agent-preferences-service'
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'
import type { ReviewDetails, ReviewRepeat } from './review-display'
import { heldByRequireRule, ruleRequestPrompt } from './rules/proposal-schema'
import { loadTargetContext } from './rules/service'
import { matchScopes } from './scope-matcher'

/** Earlier approvals of the same endpoint, within the window, that make the card offer a rule. */
const REPEAT_THRESHOLD = 2
const REPEAT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const MAX_EXAMPLES = 5

type Review = { id: string; sessionId?: string } & ReviewDetails
type Suggestion = { agentSlug: string; kind: 'api' | 'mcp'; accountId: string; endpoint: string }

const muteKey = (s: Suggestion) => `${s.accountId} ${s.endpoint}`

/** The window's approved requests (`METHOD /path`, or the tool) whose endpoint is the suggestion's. */
async function approvalsOf(s: Suggestion, now: number): Promise<string[]> {
  const since = new Date(now - REPEAT_WINDOW_MS)
  if (s.kind === 'mcp') {
    const rows = await db.select({ tool: mcpAuditLog.matchedTool }).from(mcpAuditLog).where(and(
      eq(mcpAuditLog.agentSlug, s.agentSlug), gte(mcpAuditLog.createdAt, since),
      eq(mcpAuditLog.remoteMcpId, s.accountId), eq(mcpAuditLog.policyDecision, 'approved_by_user'),
      eq(mcpAuditLog.matchedTool, s.endpoint)))
    return rows.map(() => s.endpoint)
  }
  const rows = await db.select({
    toolkit: proxyAuditLog.toolkit, host: proxyAuditLog.targetHost, path: proxyAuditLog.targetPath, method: proxyAuditLog.method,
  }).from(proxyAuditLog).where(and(
    eq(proxyAuditLog.agentSlug, s.agentSlug), gte(proxyAuditLog.createdAt, since),
    eq(proxyAuditLog.accountId, s.accountId), eq(proxyAuditLog.policyDecision, 'approved_by_user')))
  return rows
    .filter((row) => matchScopes(row.toolkit, row.method, '/' + row.path, row.host).endpoint === s.endpoint)
    .map((row) => `${row.method} /${row.path}`)
}

/** A mute younger than the window. */
async function muted(s: Suggestion, now: number): Promise<boolean> {
  const mutedAt = (await readStoredAgentPreferences(s.agentSlug)).mutedRuleSuggestions?.[muteKey(s)]
  return mutedAt !== undefined && now - mutedAt < REPEAT_WINDOW_MS
}

/**
 * The `repeat` for a review being raised: undefined without an endpoint or a session, when a require
 * rule held the request, while muted, below the threshold, or when the read fails.
 */
export async function repeatOf(
  agentSlug: string,
  request: { kind: 'api' | 'mcp'; accountId: string; endpoint?: string; callerSessionId?: string; ruleOutcomes?: Array<{ effect?: string; result: string }> },
): Promise<ReviewRepeat | undefined> {
  const { endpoint } = request
  if (!endpoint || !request.callerSessionId || heldByRequireRule(request.ruleOutcomes)) return undefined
  const s = { agentSlug, kind: request.kind, accountId: request.accountId, endpoint }
  const now = Date.now()
  try {
    if (await muted(s, now)) return undefined
    const count = (await approvalsOf(s, now)).length
    return count >= REPEAT_THRESHOLD ? { count, endpoint } : undefined
  } catch (error) {
    console.warn('[rule-suggestion] Could not count earlier approvals:', error)
    return undefined
  }
}

/**
 * The suggestion a plain API or MCP review in a session offers, or null. `repeatOf` set `repeat` only
 * after its own checks.
 */
function suggestionOf(agentSlug: string, review: Review): (Suggestion & { sessionId: string }) | null {
  const { repeat, sessionId, reviewType: kind } = review
  if (!repeat || !sessionId || !kind || review.ruleProposal || review.xAgent) return null
  return { agentSlug, kind, accountId: review.accountId, endpoint: repeat.endpoint, sessionId }
}

/**
 * The rule request: each approved request with its count (this one included, up to `MAX_EXAMPLES`),
 * or the MCP tool. A rule is chosen over a broader allow, so it asks for no more than was approved.
 */
async function ruleNote(s: Suggestion, review: Review): Promise<string> {
  const widen = 'If what you are doing needs a wider rule, say why on the card.'
  const counts = new Map([[`${review.method} /${review.targetPath}`, 1]])
  if (s.kind === 'api') for (const path of await approvalsOf(s, Date.now())) counts.set(path, (counts.get(path) ?? 0) + 1)
  const description = s.kind === 'mcp'
    ? `I keep approving calls to its ${s.endpoint} tool and chose a rule over a broader allow, so cover only the calls I approved. ${widen}`
    : [
        'I keep approving these and chose a rule over a broader allow, so cover only what I approved. Approved in the last 7 days:',
        ...[...counts].slice(0, MAX_EXAMPLES).map(([path, count]) => `${count}× ${path}`),
        `They are ${review.endpointDescription ? `"${review.endpointDescription}" ` : ''}requests (${s.endpoint}).`,
        `Keep fixed what is the same across them, such as the repository, thread or recipient. Leave open only what differs and the content I expect to change. ${widen}`,
      ].join('\n')
  const target = await loadTargetContext({ kind: s.kind, targetId: s.accountId })
  return ruleRequestPrompt({
    kind: s.kind, targetId: s.accountId, targetName: target?.name ?? review.toolkit, description, appliesTo: 'agent', askIfUnclear: false,
  })
}

/**
 * "Allow and let the agent draft a rule": allow the review and, for the click whose allow settled
 * it, claim the mute and ask the review's session for a rule for this agent only. A click that finds
 * the suggestion already muted is a plain allow. The note is a hidden message, queued into the
 * running turn or starting one, and nothing the session waits on is cancelled. When the note cannot
 * be built or delivered the mute is removed, so a card can offer the rule again.
 */
export async function allowWithRule(agentSlug: string, review: Review): Promise<'allowed' | 'not_found' | 'not_offered'> {
  const s = suggestionOf(agentSlug, review)
  if (!s) return 'not_offered'
  const actor = await agents.require(agentSlug)
  if (!(await actor.inputs.reviews.submit(review.id, 'allow'))) return 'not_found'
  const key = muteKey(s)
  if (!(await muteRuleSuggestion(agentSlug, key, REPEAT_WINDOW_MS))) return 'allowed'
  try {
    await actor.messages.deliver({
      sessionId: s.sessionId,
      content: `${SYSTEM_MESSAGE_PREFIX}${await ruleNote(s, review)}`,
      uuid: randomUUID(),
      options: { shouldQuery: true },
      promote: true,
      coalesce: true,
    })
  } catch (error) {
    await unmuteRuleSuggestion(agentSlug, key)
    throw error
  }
  return 'allowed'
}
