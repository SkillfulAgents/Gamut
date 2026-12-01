/**
 * Container-to-host proxy rule endpoints (create / list / delete).
 *
 * Auth: the calling agent's proxy token (Bearer). An agent can only touch rules
 * on accounts and MCP servers mapped to it.
 *
 * Creating a rule waits on a person's confirmation: the draft (the agent's
 * own patterns, code or prompt, and tests) is validated, restated from its
 * code or prompt by a separate model call the agent cannot see or steer, and
 * shown on a review card. Deleting a rule waits on a person's confirmation too.
 * Listing does not, but it shows the agent the code or prompt of only the rules
 * it wrote.
 *
 * Create and delete answer at once with a proposal id (202); the agent then
 * polls /wait, each call held briefly, until the proposal settles. Holding one
 * request for the whole decision does not survive the proxies between a cloud
 * agent and the host, which cut requests off at 30 s and carry on with the
 * work behind them. The proposal and its work live outside this request
 * (see proxy/rules/proposals.ts), so any process can serve each call.
 */
import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import { requireAgentCaller } from '../middleware/agent-caller'
import { listRules, toRuleView, type RuleTarget } from '@shared/lib/proxy/rules/store'
import { agentCanUseTarget } from '@shared/lib/proxy/rules/service'
import {
  cancelProposal,
  checkCreate,
  checkDelete,
  createRuleSchema,
  ruleTargetSchema,
  startProposal,
  TooManyProposalsError,
  waitForProposal,
  type ProposalOutcome,
  type ProposalWork,
} from '@shared/lib/proxy/rules/proposals'
import { RULE_HELPERS_DOC } from '@shared/lib/proxy/rules/helpers-source'
import { RULE_INPUT_DOC } from '@shared/lib/proxy/rules/input'

type Variables = { callerSlug: string }
const xAgentRules = new Hono<{ Variables: Variables }>()

xAgentRules.use('*', requireAgentCaller)

const proposalSchema = z.object({ proposalId: z.string().min(1) })

function answer(c: Context<{ Variables: Variables }>, outcome: ProposalOutcome) {
  return c.json(outcome.body, outcome.status as ContentfulStatusCode)
}

async function start(c: Context<{ Variables: Variables }>, work: ProposalWork) {
  let proposalId: string
  try {
    proposalId = await startProposal(c.get('callerSlug'), work)
  } catch (error) {
    if (!(error instanceof TooManyProposalsError)) throw error
    return c.json({ error: 'too_many_pending', message: 'This agent already has several rule requests waiting. Wait for those first.' }, 429)
  }
  return c.json({ proposalId, status: 'pending' }, 202)
}

/** Reference docs the agent tool can surface (input shape, helpers). */
xAgentRules.post('/docs', (c) => c.json({ input: RULE_INPUT_DOC, helpers: RULE_HELPERS_DOC }))

xAgentRules.post('/list', zValidator('json', ruleTargetSchema), async (c) => {
  const callerSlug = c.get('callerSlug')
  const target: RuleTarget = c.req.valid('json')
  if (!await agentCanUseTarget(callerSlug, target)) {
    return c.json({ error: 'That account or MCP server is not available to this agent.' }, 404)
  }
  // The agent sees the code or prompt of the rules it wrote (so it can replace them);
  // of any other rule only what it is and what it does in a sentence.
  const rules = (await listRules(target, callerSlug)).map(toRuleView).map((rule) => (
    rule.createdBy === 'agent' && rule.createdByAgentSlug === callerSlug
      ? rule
      : {
        id: rule.id,
        effect: rule.effect,
        name: rule.name,
        version: rule.version,
        createdBy: rule.createdBy,
        appliesTo: rule.agentSlug === null ? 'all_agents' : 'agent',
      }
  ))
  return c.json({ rules })
})

/** Waits (briefly) for a create or delete proposal: 202 while it is pending, else its final answer. */
xAgentRules.post('/wait', zValidator('json', proposalSchema), async (c) => {
  const { proposalId } = c.req.valid('json')
  const proposal = await waitForProposal(c.get('callerSlug'), proposalId, c.req.raw.signal)
  if (!proposal) {
    return c.json({ error: 'unknown_proposal', message: 'No such rule request. It expired or the app restarted; submit it again.' }, 404)
  }
  if (proposal.state === 'running') return c.json({ proposalId, status: 'pending' }, 202)
  if (proposal.state === 'failed') return c.json({ error: 'proposal_failed', message: 'The rule request failed on the host. Nothing was saved.' }, 500)
  return answer(c, proposal.outcome)
})

/** Withdraws a pending proposal and its review card. */
xAgentRules.post('/cancel', zValidator('json', proposalSchema), async (c) => {
  return c.json({ ok: await cancelProposal(c.get('callerSlug'), c.req.valid('json').proposalId) })
})

xAgentRules.post('/delete', zValidator('json', z.object({ ruleId: z.string().min(1), _callerSessionId: z.string().optional() })), async (c) => {
  const { ruleId, _callerSessionId } = c.req.valid('json')
  const checked = await checkDelete(c.get('callerSlug'), ruleId)
  if (!checked.ok) return answer(c, checked.outcome)
  return start(c, { op: 'delete', ruleId, callerSessionId: _callerSessionId })
})

xAgentRules.post('/create', zValidator('json', createRuleSchema), async (c) => {
  const request = c.req.valid('json')
  const checked = await checkCreate(c.get('callerSlug'), request)
  if (!checked.ok) return answer(c, checked.outcome)
  return start(c, { op: 'create', request })
})

export default xAgentRules
