/**
 * An agent's proxy rule proposals: a create or a delete that waits on a
 * person's decision on a review card.
 *
 * Proxies in front of the app cut requests off at 30–60 s, so the agent starts
 * a proposal, gets its id at once, and polls it with short waits. Any process
 * can serve any of those calls: the proposals' state is one AppState record
 * per agent, and the work is a Task, which runs wherever the TaskManager runs
 * it.
 *
 * A proposal its agent has not polled within the lease is abandoned: the work
 * stops and withdraws its card, so no rule is saved that nobody will hear
 * about. A settled proposal's answer is kept for a while, then dropped.
 */
import { z } from 'zod'
import { agents } from '@shared/lib/agent-actor'
import { appState, defineNamespace, defineTopic, reduceRecord, type RecordChange } from '../../app-state'
import { background } from '../../background'
import { Task, taskManager, type TaskContext, type TaskResult } from '../../background-work'
import { awaitReview } from '../review-request'
import { auditRuleChange, auditRuleDecision } from './audit-events'
import { MAX_RULES_PER_TARGET, ruleLogic } from './engine'
import type { RuleProposalReview } from './proposal-schema'
import { agentCanUseTarget, coverageLabels, loadTargetContext, prepareDraft, promptJudgeName, type TargetContext } from './service'
import { addRuleVersion, createRule, deleteRule, getRule, listRules, toRuleView, type RuleTarget } from './store'

const PROPOSAL_TIMING = { waitMs: 20_000, leaseMs: 60_000 }
const KEEP_MS = 10 * 60_000
const MAX_RUNNING_PER_AGENT = 5

export function _setProposalTimingForTest(timing: Partial<typeof PROPOSAL_TIMING>): void {
  Object.assign(PROPOSAL_TIMING, timing)
}

export const ruleTargetSchema = z.object({
  kind: z.enum(['api', 'mcp']),
  targetId: z.string().min(1),
})

const testCaseSchema = z.object({
  name: z.string().min(1).max(200),
  input: z.record(z.string(), z.unknown()),
  expect: z.boolean(),
})

export const createRuleSchema = ruleTargetSchema.extend({
  effect: z.enum(['allow', 'require']).default('allow'),
  description: z.string().min(1).max(2000),
  patterns: z.array(z.string()).min(1).max(50),
  code: z.string().min(1).max(20_000).optional(),
  prompt: z.string().min(1).max(20_000).optional(),
  tests: z.array(testCaseSchema).min(1).max(100),
  appliesTo: z.enum(['agent', 'all_agents']).default('agent'),
  replacesRuleId: z.string().optional(),
  // The calling Claude session, so the approval card shows in that session and its chat.
  _callerSessionId: z.string().optional(),
}).refine((rule) => rule.code !== undefined || rule.prompt !== undefined, { error: 'Give the rule code, a prompt, or both.' })
export type CreateRuleRequest = z.infer<typeof createRuleSchema>

const workSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create'), request: createRuleSchema }),
  z.object({ op: z.literal('delete'), ruleId: z.string().min(1), callerSessionId: z.string().optional() }),
])
export type ProposalWork = z.infer<typeof workSchema>

/** The HTTP answer the agent gets. */
const outcomeSchema = z.object({ status: z.number().int(), body: z.record(z.string(), z.unknown()) })
export type ProposalOutcome = z.infer<typeof outcomeSchema>

const proposalSchema = z.discriminatedUnion('state', [
  // `run` is the run of the work that may record the answer: the latest one to start.
  z.object({ state: z.literal('running'), leaseUntil: z.number(), run: z.string().optional() }),
  z.object({ state: z.literal('done'), outcome: outcomeSchema, keepUntil: z.number() }),
  z.object({ state: z.literal('failed'), keepUntil: z.number() }),
])
export type Proposal = z.infer<typeof proposalSchema>
type Proposals = Record<string, Proposal>

// One record per agent, so its limit on running proposals is one decision.
const proposalsByAgent = defineNamespace({
  name: 'proxy-rules:proposals',
  consistency: 'strong',
  schema: z.record(z.string(), proposalSchema),
  expiry: { ttlMs: KEEP_MS, onUpdate: 'reset' },
})
const recordKey = (agentSlug: string) => proposalsByAgent.key(agentSlug)

/** A hint that a proposal settled: its waiters read the record again. */
const proposalSettled = defineTopic({ name: 'events:proxy-rules:proposal-settled', schema: z.object({ proposalId: z.string() }) })

const RULE_PROPOSAL_TASK = 'proxy-rules.proposal'
const jobId = (proposalId: string) => `${RULE_PROPOSAL_TASK}:${proposalId}`

/** Drops abandoned proposals and expired answers. */
function live(proposals: Proposals | null, now: number): Proposals {
  return Object.fromEntries(Object.entries(proposals ?? {})
    .filter(([, proposal]) => (proposal.state === 'running' ? proposal.leaseUntil : proposal.keepUntil) > now))
}

const orNull = (proposals: Proposals) => (Object.keys(proposals).length ? proposals : null)

export class TooManyProposalsError extends Error {}

/** Records the proposal and schedules its work. Throws TooManyProposalsError over the agent's limit. */
export async function startProposal(agentSlug: string, work: ProposalWork): Promise<string> {
  const proposalId = crypto.randomUUID()
  const started = await reduceRecord(recordKey(agentSlug), (current) => {
    const now = Date.now()
    const proposals = live(current, now)
    const running = Object.values(proposals).filter((proposal) => proposal.state === 'running').length
    if (running >= MAX_RUNNING_PER_AGENT) return { result: false }
    return { result: true, value: { ...proposals, [proposalId]: { state: 'running' as const, leaseUntil: now + PROPOSAL_TIMING.leaseMs } } }
  })
  if (!started) throw new TooManyProposalsError()
  try {
    await taskManager().at(Date.now(), jobId(proposalId), { taskType: RULE_PROPOSAL_TASK, payload: { agentSlug, proposalId, work } })
  } catch (error) {
    await reduceRecord(recordKey(agentSlug), (current) => {
      const rest = Object.fromEntries(Object.entries(live(current, Date.now())).filter(([id]) => id !== proposalId))
      return { result: undefined, value: orNull(rest) }
    })
    throw error
  }
  return proposalId
}

/**
 * Waits up to the wait time for the proposal to settle. Undefined when the
 * agent has no such proposal (never started, another agent's, or expired).
 */
export async function waitForProposal(agentSlug: string, proposalId: string, signal?: AbortSignal): Promise<Proposal | undefined> {
  const listening = new AbortController()
  let settled!: () => void
  const changed = new Promise<void>((resolve) => { settled = resolve })
  // Listen before the first read, so a settle between the two is not missed.
  await appState().subscribe([proposalSettled.channel(proposalId)], () => settled(), { signal: listening.signal })
  try {
    const proposal = await renewLease(agentSlug, proposalId)
    if (proposal?.state !== 'running') return proposal
    await Promise.race([changed, pause(PROPOSAL_TIMING.waitMs, signal ? AbortSignal.any([listening.signal, signal]) : listening.signal)])
    return await renewLease(agentSlug, proposalId)
  } finally {
    listening.abort()
  }
}

/** Stops the proposal's work, which withdraws its card. False when the agent has no such proposal. */
export async function cancelProposal(agentSlug: string, proposalId: string): Promise<boolean> {
  if (!(await appState().get(recordKey(agentSlug)))?.value[proposalId]) return false
  await taskManager().cancel(jobId(proposalId))
  return true
}

/** The proposal as it is now. A running one's lease starts again: its agent is still waiting. */
async function renewLease(agentSlug: string, proposalId: string): Promise<Proposal | undefined> {
  return reduceRecord(recordKey(agentSlug), (current): RecordChange<Proposals, Proposal | undefined> => {
    const now = Date.now()
    const proposals = live(current, now)
    const proposal = proposals[proposalId]
    if (proposal?.state !== 'running') return { result: proposal }
    const renewed = { ...proposal, leaseUntil: now + PROPOSAL_TIMING.leaseMs }
    return { result: renewed, value: { ...proposals, [proposalId]: renewed } }
  })
}

/**
 * Makes `run` the run that may record the proposal's answer. A job that a
 * replaced manager runs again takes the proposal over from the run before it.
 * False when the proposal is no longer running.
 */
async function claim(agentSlug: string, proposalId: string, run: string): Promise<boolean> {
  return reduceRecord(recordKey(agentSlug), (current) => {
    const proposal = current?.[proposalId]
    if (proposal?.state !== 'running') return { result: false }
    return { result: true, value: { ...live(current, Date.now()), [proposalId]: { ...proposal, run } } }
  })
}

/**
 * Records the answer while the proposal is still running and `run` still
 * holds it. Its lease may have lapsed meanwhile: a rule already saved still
 * gets its answer.
 */
async function settle(agentSlug: string, proposalId: string, run: string, proposal: Proposal): Promise<void> {
  const written = await reduceRecord(recordKey(agentSlug), (current) => {
    const running = current?.[proposalId]
    if (running?.state !== 'running' || running.run !== run) return { result: false }
    return { result: true, value: { ...live(current, Date.now()), [proposalId]: proposal } }
  })
  if (written) await appState().publish(proposalSettled.channel(proposalId), { proposalId })
}

const SETTLE_ATTEMPTS = 3
const SETTLE_RETRY_MS = 500

/**
 * Records the answer, and tries a failed write again: the rule may already be saved, and the agent
 * must hear so. The run's hold on the proposal makes a repeated write safe. A write that keeps
 * failing is reported, and the proposal stays running until its lease lapses.
 */
async function settleAnswer(agentSlug: string, proposalId: string, run: string, answer: Proposal): Promise<void> {
  for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt++) {
    try {
      await settle(agentSlug, proposalId, run, answer)
      return
    } catch (error) {
      if (attempt === SETTLE_ATTEMPTS) {
        console.error('[proxy-rules] Could not record the answer of a proposal:', error)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_MS))
    }
  }
}

/** Resolves true once the agent has stopped polling: the lease ran out, or the proposal is gone. False once `signal` aborts. */
async function leaseLapsed(agentSlug: string, proposalId: string, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    const proposal = (await appState().get(recordKey(agentSlug)))?.value[proposalId]
    if (proposal?.state !== 'running') return !proposal
    const left = proposal.leaseUntil - Date.now()
    if (left <= 0) return true
    await pause(left, signal)
  }
  return false
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

type Checked<T> = { ok: true; value: T } | { ok: false; outcome: ProposalOutcome }

const refuse = (status: number, body: Record<string, unknown>) => ({ ok: false as const, outcome: { status, body } })

interface CreateInputs {
  target: RuleTarget
  context: TargetContext
  replaces: Awaited<ReturnType<typeof getRule>>
}

/**
 * What a create needs, or the answer that refuses it. The route checks before
 * it starts the proposal, so the agent hears at once; the work checks again
 * when it runs, from the stored request.
 */
export async function checkCreate(agentSlug: string, request: CreateRuleRequest): Promise<Checked<CreateInputs>> {
  const target: RuleTarget = { kind: request.kind, targetId: request.targetId }
  if (!await agentCanUseTarget(agentSlug, target)) {
    return refuse(404, { error: 'That account or MCP server is not available to this agent.' })
  }
  const context = await loadTargetContext(target)
  if (!context) return refuse(404, { error: 'That account or MCP server no longer exists.' })
  if (!request.replacesRuleId && (await listRules(target)).length >= MAX_RULES_PER_TARGET) {
    return refuse(422, { error: 'too_many_rules', message: `This connection already has ${MAX_RULES_PER_TARGET} rules. Replace or delete one first.` })
  }

  let replaces = null
  if (request.replacesRuleId) {
    replaces = await getRule(request.replacesRuleId)
    const replacesTarget = replaces ? ruleTarget(replaces.rule) : null
    if (!replaces || replacesTarget?.kind !== target.kind || replacesTarget.targetId !== target.targetId
      || (replaces.rule.agentSlug !== null && replaces.rule.agentSlug !== agentSlug)) {
      return refuse(404, { error: 'The rule to replace was not found on this target.' })
    }
  }
  return { ok: true, value: { target, context, replaces } }
}

interface DeleteInputs {
  existing: NonNullable<Awaited<ReturnType<typeof getRule>>>
  target: RuleTarget
  context: TargetContext
}

/** What a delete needs, or the answer that refuses it. Checked before the proposal starts and again when it runs. */
export async function checkDelete(agentSlug: string, ruleId: string): Promise<Checked<DeleteInputs>> {
  const existing = await getRule(ruleId)
  const target = existing ? ruleTarget(existing.rule) : null
  if (!existing || !target || !await agentCanUseTarget(agentSlug, target)
    || (existing.rule.agentSlug !== null && existing.rule.agentSlug !== agentSlug)) {
    return refuse(404, { error: 'Rule not found.' })
  }
  const context = await loadTargetContext(target)
  if (!context) return refuse(404, { error: 'That account or MCP server no longer exists.' })
  return { ok: true, value: { existing, target, context } }
}

async function runProposal(agentSlug: string, work: ProposalWork, signal: AbortSignal): Promise<ProposalOutcome> {
  if (work.op === 'delete') {
    const checked = await checkDelete(agentSlug, work.ruleId)
    return checked.ok ? proposeDelete({ callerSlug: agentSlug, callerSessionId: work.callerSessionId, ...checked.value, signal }) : checked.outcome
  }
  const checked = await checkCreate(agentSlug, work.request)
  return checked.ok ? proposeRule({ callerSlug: agentSlug, body: work.request, ...checked.value, signal }) : checked.outcome
}

async function proposeDelete({ callerSlug, callerSessionId, existing, target, context, signal }: DeleteInputs & {
  callerSlug: string
  callerSessionId?: string
  signal: AbortSignal
}): Promise<ProposalOutcome> {
  // Deleting always asks the user: an allow rule's requests go back to
  // review, and a require rule's go through without it.
  const rule = toRuleView(existing)
  const consequence = rule.effect === 'require'
    ? 'Requests this rule holds for review will go through without review if your permissions allow them.'
    : 'Requests this rule lets through will go back to review.'
  const proposal: RuleProposalReview = {
    ruleKind: target.kind,
    targetId: target.targetId,
    targetName: context.name,
    appliesTo: rule.agentSlug === null ? 'all_agents' : 'agent',
    effect: rule.effect,
    description: rule.description,
    name: rule.name,
    restatement: rule.restatement,
    patterns: rule.patterns,
    code: rule.code,
    prompt: rule.prompt,
    tests: [],
    coverage: [],
    warnings: [consequence],
    deletesRuleId: rule.id,
  }
  let decision: 'allow' | 'deny'
  try {
    const reviews = (await agents.require(callerSlug)).inputs.reviews
    decision = (await awaitReview(reviews, (raise) => reviews.request({
      accountId: target.targetId,
      reviewType: target.kind,
      toolkit: context.toolkit ?? context.name,
      method: 'RULE',
      targetPath: `proxy-rules/${rule.id}`,
      matchedScopes: [],
      scopeDescriptions: {},
      endpointDescription: `Delete rule "${rule.name}" on ${context.name}?`,
      ruleProposal: proposal,
      callerSessionId,
    }, raise), { signal })).decision
  } catch {
    await auditRuleDecision({ proposal, approved: false, agentSlug: callerSlug, via: 'timeout' })
    return { status: 408, body: { error: 'review_timeout', message: 'Deleting the rule needed approval but the request timed out. It was not deleted.' } }
  }
  if (decision === 'deny') {
    return { status: 403, body: { error: 'denied_by_user', message: 'The user kept this rule.' } }
  }
  // Delete only the version the user was shown.
  if (!await deleteRule(existing.rule.id, existing.version.id)) {
    return { status: 409, body: { error: 'rule_changed', message: 'The rule changed or was deleted while waiting for approval. It was not deleted.' } }
  }
  await auditRuleChange('deleted', rule, { by: 'agent', agentSlug: callerSlug })
  return { status: 200, body: { ok: true, deleted: existing.rule.id } }
}

async function proposeRule({ callerSlug, body, target, context, replaces, signal }: CreateInputs & {
  callerSlug: string
  body: CreateRuleRequest
  signal: AbortSignal
}): Promise<ProposalOutcome> {
  const logic = ruleLogic(body.code, body.prompt)
  if (!logic) return { status: 400, body: { error: 'Give the rule code, a prompt, or both.' } }
  const prepared = await prepareDraft(context, {
    kind: body.kind,
    effect: body.effect,
    description: body.description,
    patterns: body.patterns,
    ...logic,
    tests: body.tests,
  })
  if (!prepared.report.ok) {
    // Nothing reaches a person until the draft passes its own tests.
    return {
      status: 422,
      body: {
        error: 'invalid_rule',
        message: 'The rule was not submitted for approval. Fix the errors and try again.',
        errors: prepared.report.errors,
        failedTests: prepared.report.testResults.filter((r) => !r.passed),
        warnings: prepared.report.warnings,
      },
    }
  }

  const appliesTo = replaces ? (replaces.rule.agentSlug === null ? 'all_agents' : 'agent') : body.appliesTo
  const proposal: RuleProposalReview = {
    ruleKind: body.kind,
    targetId: body.targetId,
    targetName: context.name,
    appliesTo,
    effect: body.effect,
    description: body.description,
    name: prepared.name,
    restatement: prepared.restatement,
    patterns: body.patterns,
    ...logic,
    ...(logic.prompt === undefined ? {} : { judgedBy: await promptJudgeName() }),
    tests: prepared.report.testResults.map((r) => ({
      name: r.name,
      expect: r.expect,
      passed: r.passed,
      result: r.outcome.result,
    })),
    coverage: coverageLabels(prepared.report),
    warnings: prepared.report.warnings,
    ...(replaces ? { replacesRuleId: replaces.rule.id } : {}),
  }

  let decision: 'allow' | 'deny'
  try {
    const reviews = (await agents.require(callerSlug)).inputs.reviews
    decision = (await awaitReview(reviews, (raise) => reviews.request({
      accountId: body.targetId,
      reviewType: body.kind,
      toolkit: context.toolkit ?? context.name,
      method: 'RULE',
      targetPath: replaces ? `proxy-rules/${replaces.rule.id}` : 'proxy-rules',
      matchedScopes: [],
      scopeDescriptions: {},
      endpointDescription: replaces
        ? `Update rule "${prepared.name}" on ${context.name}?`
        : `Add rule "${prepared.name}" on ${context.name}?`,
      ruleProposal: proposal,
      callerSessionId: body._callerSessionId,
    }, raise), { signal })).decision
  } catch {
    await auditRuleDecision({ proposal, approved: false, agentSlug: callerSlug, via: 'timeout' })
    return { status: 408, body: { error: 'review_timeout', message: 'The rule needed approval but the request timed out. It was not saved.' } }
  }
  if (decision === 'deny') {
    return { status: 403, body: { error: 'denied_by_user', message: 'The user rejected this rule. It was not saved.' } }
  }

  const version = {
    effect: body.effect,
    name: prepared.name,
    description: body.description,
    restatement: prepared.restatement,
    patterns: body.patterns,
    ...logic,
    tests: body.tests,
    warnings: prepared.report.warnings,
    toolSchemaHash: prepared.report.toolSchemaHash,
  }
  const saved = replaces
    ? await addRuleVersion(replaces.rule.id, version, replaces.version.id)
    : await createRule({
      target,
      agentSlug: appliesTo === 'agent' ? callerSlug : null,
      createdBy: 'agent',
      createdByAgentSlug: callerSlug,
      version,
      maxRules: MAX_RULES_PER_TARGET,
    })
  if (!saved) {
    return replaces
      ? { status: 409, body: { error: 'rule_changed', message: 'The rule changed or was deleted while awaiting approval. It was not saved.' } }
      : { status: 409, body: { error: 'too_many_rules', message: `This connection reached ${MAX_RULES_PER_TARGET} rules while awaiting approval. It was not saved.` } }
  }
  const view = toRuleView(saved)
  await auditRuleChange(replaces ? 'updated' : 'created', view, { by: 'agent', agentSlug: callerSlug })
  return { status: 200, body: { ok: true, rule: view } }
}

function ruleTarget(rule: { kind: 'api' | 'mcp'; accountId: string | null; mcpId: string | null }): RuleTarget | null {
  const targetId = rule.kind === 'api' ? rule.accountId : rule.mcpId
  return targetId ? { kind: rule.kind, targetId } : null
}

const payloadSchema = z.object({ agentSlug: z.string().min(1), proposalId: z.string().min(1), work: workSchema })
type ProposalPayload = z.infer<typeof payloadSchema>

class RuleProposalTask extends Task<ProposalPayload> {
  readonly type = RULE_PROPOSAL_TASK
  readonly payloadSchema = payloadSchema

  async execute({ agentSlug, proposalId, work }: ProposalPayload, ctx: TaskContext): Promise<TaskResult<ProposalPayload>> {
    // A run after a replaced manager finds the proposal already answered and raises no second card,
    // or takes it over: the run before it can no longer record an answer.
    const run = crypto.randomUUID()
    if (!await claim(agentSlug, proposalId, run)) return { kind: 'done' }
    const finished = new AbortController()
    const abandoned = new AbortController()
    background(leaseLapsed(agentSlug, proposalId, AbortSignal.any([ctx.signal, finished.signal])).then((lapsed) => {
      if (lapsed) abandoned.abort(new Error('abandoned'))
    }), { name: 'proxy-rules.proposal-lease' })
    let answer: Proposal
    try {
      const outcome = await runProposal(agentSlug, work, AbortSignal.any([ctx.signal, abandoned.signal]))
      answer = { state: 'done', outcome, keepUntil: Date.now() + KEEP_MS }
    } catch (error) {
      console.error('[proxy-rules] Proposal failed:', error)
      answer = { state: 'failed', keepUntil: Date.now() + KEEP_MS }
    } finally {
      finished.abort()
    }
    await settleAnswer(agentSlug, proposalId, run, answer)
    return { kind: 'done' }
  }
}
export const ruleProposalTask = new RuleProposalTask()
