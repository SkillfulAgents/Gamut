import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAnswer, DecisionRequest, DecisionResult } from '@shared/lib/decision/types'

const decide = vi.hoisted(() => vi.fn<(request: DecisionRequest) => Promise<DecisionResult>>())
vi.mock('@shared/lib/decision/decide', () => ({ decide }))

import { evaluateRules, MAX_PROMPT_TESTS, testCaseInput, validateRuleDraft, type ActiveRule, type RuleDraft } from './engine'
import { buildApiRuleInput, buildMcpRuleInput, MAX_RULE_BODY_BYTES } from './input'
import { MAX_SHOWN_CHARS, runPromptRules, showRequest } from './prompt'

const SEND = { method: 'POST', path: '/gmail/v1/users/me/messages/send' }
const email = (text: string) => testCaseInput('api', { ...SEND, body: { raw: Buffer.from(`To: a@b.co\r\n\r\n${text}`).toString('base64url') } })

/** Answer each question by the text of its instructions and the request. */
function answering(answer: (instructions: string, state: string) => number | 'refused', source: DecisionResult['source'] = 'decision-model') {
  decide.mockImplementation(async ({ state, questions }) => ({
    source,
    answers: Object.fromEntries(Object.entries(questions).map(([name, { instructions }]): [string, DecisionAnswer] => {
      const value = answer(instructions, String(state))
      return [name, value === 'refused' ? { type: 'refused' } : { type: 'yesno', probability: value }]
    })),
  }))
}

beforeEach(() => {
  decide.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('what the model is shown', () => {
  it('is the decoded request without credentials, and nothing is said to be missing', () => {
    const body = new TextEncoder().encode(JSON.stringify({ raw: Buffer.from('To: a@b.co\r\n\r\nRevenue was $4.2M').toString('base64url') }))
    const shown = showRequest(buildApiRuleInput({
      ...SEND, host: 'gmail.googleapis.com', search: '?alt=json', body: body.buffer as ArrayBuffer,
      headers: new Headers({ 'content-type': 'application/json', authorization: 'Bearer secret' }),
    }))
    expect(JSON.parse(shown.text)).toEqual({
      method: 'POST', host: 'gmail.googleapis.com', path: SEND.path, query: { alt: 'json' },
      headers: { 'content-type': 'application/json' }, body: { raw: 'To: a@b.co\r\n\r\nRevenue was $4.2M' },
    })
    expect(shown.missing).toEqual([])
    expect(JSON.parse(showRequest(buildMcpRuleInput({ tool: 'send', args: { text: 'hi' } })).text)).toEqual({ tool: 'send', arguments: { text: 'hi' } })
  })

  it('keeps the start and the end of a long request, marks the cut and says how much is gone', () => {
    const shown = showRequest(buildMcpRuleInput({ tool: 'send', args: { text: `START ${'🙂 word '.repeat(20_000)} END` } }))
    expect(shown.text.length).toBeLessThan(MAX_SHOWN_CHARS + 100)
    expect(shown.text).toMatch(/^\{"tool":"send","arguments":\{"text":"START /)
    expect(shown.text).toMatch(/ END"\}\}$/)
    const [, cut] = /\n\[([\d,]+) characters cut here\]\n/.exec(shown.text) ?? []
    expect(shown.missing).toEqual([expect.stringContaining(`${cut} of its 160,0`)])
    expect(shown.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  it('names what cannot be shown: attachments, binary bodies and oversized ones', () => {
    const pdf = Buffer.alloc(3_000, 0xff)
    expect(showRequest(buildMcpRuleInput({ tool: 'send', args: { file: pdf.toString('base64') } })).missing)
      .toEqual([expect.stringContaining('3,000 bytes of binary content')])
    const upload = (bytes: number, type: string) => showRequest(buildApiRuleInput({
      ...SEND, host: 'x', search: '', headers: new Headers({ 'content-type': type }), body: new ArrayBuffer(bytes),
    })).missing
    expect(upload(2_000, 'application/pdf')).toEqual([expect.stringContaining('None of the body is shown, because it is not text (2,000 bytes, application/pdf).')])
    expect(upload(MAX_RULE_BODY_BYTES + 1, 'application/json')).toEqual([expect.stringContaining('None of the body is shown, because it is too large (5,242,881 bytes, application/json).')])
    expect(upload(0, 'application/json')).toEqual([])
    expect(showRequest(buildMcpRuleInput({ tool: 'send', args: { x: 'y'.repeat(MAX_RULE_BODY_BYTES) } })).missing)
      .toEqual([expect.stringContaining('None of the arguments are shown, because they are too large.')])
  })
})

describe('runPromptRules', () => {
  const hold = { effect: 'require' as const, prompt: 'Emails with financial figures' }
  const pass = { effect: 'allow' as const, prompt: 'Replies that agree on a time' }

  it('asks about every rule in one call, each with its own prompt', async () => {
    answering((instructions) => (instructions.includes(hold.prompt) ? 0.02 : 0.97))
    const outcomes = await runPromptRules([hold, pass], email('See you at 3'))
    expect(outcomes.map((o) => o.result)).toEqual(['true', 'false'])
    expect(outcomes[0].detail).toBe('98% sure it is fine (decision model)')
    expect(decide).toHaveBeenCalledTimes(1)
  })

  it.each([
    // [effect, probability that the request needs review, result]
    ['require', 0.02, 'true'], ['require', 0.5, 'true'], ['require', 0.6, 'unsure'], ['require', 0.97, 'false'],
    ['allow', 0.02, 'true'], ['allow', 0.5, 'true'], ['allow', 0.6, 'unsure'], ['allow', 0.97, 'false'],
  ] as const)('%s with a %d chance of needing review is %s', async (effect, probability, result) => {
    answering(() => probability)
    expect((await runPromptRules([{ effect, prompt: 'x' }], email('hi')))[0].result).toBe(result)
  })

  it('tells the model when it does not see everything, and only then', async () => {
    answering(() => 0)
    const instructions = () => decide.mock.lastCall?.[0].questions.rule_0.instructions
    await runPromptRules([pass], email('hi'))
    expect(instructions()).not.toContain('not shown the whole request')
    await runPromptRules([pass], email('word '.repeat(50_000)))
    expect(instructions()).toContain('You are not shown the whole request, though all of it would be sent. It is too long to show in full')
  })

  it('lets a trimmed request through when the model finds it fine', async () => {
    answering(() => 0.01)
    expect((await runPromptRules([pass], email('word '.repeat(50_000))))[0].result).toBe('true')
  })

  it('has no answer when the model refuses or cannot be reached, for either effect', async () => {
    answering(() => 'refused')
    expect((await runPromptRules([hold, pass], email('hi'))).map((o) => o.result)).toEqual(['no_answer', 'no_answer'])
    decide.mockRejectedValue(new Error('500 with the key sk-123 in it'))
    expect(await runPromptRules([hold], email('hi'))).toEqual([{ result: 'no_answer', detail: 'no model could be reached' }])
  })

  it('says when the summarizer answered', async () => {
    answering(() => 0, 'summarizer')
    expect((await runPromptRules([hold], email('hi')))[0].detail).toBe('100% sure it is fine (summarizer model)')
  })
})

describe('evaluateRules with prompts', () => {
  const base = { version: 1, kind: 'api' as const, restatement: '', patterns: ['POST /gmail/v1/users/*/messages/send'], toolSchemaHash: null }
  const prompt = (id: string, effect: ActiveRule['effect']): ActiveRule => ({ ...base, ruleId: id, versionId: id, name: id, effect, prompt: `<${id}>` })
  const code = (id: string, effect: ActiveRule['effect'], source: string): ActiveRule => ({ ...base, ruleId: id, versionId: id, name: id, effect, code: source })
  const ran = (result: Awaited<ReturnType<typeof evaluateRules>>) => result.evaluations.map((e) => `${e.ruleId}:${e.outcome.result}`)

  it('holds a request the policy allows when a require prompt does not find it fine', async () => {
    answering(() => 0.6)
    expect(await evaluateRules([prompt('hold', 'require')], email('x'), 'allow')).toMatchObject({ decision: 'review', heldBy: { ruleId: 'hold', outcome: { result: 'unsure' } } })
    answering(() => 0.01)
    expect(await evaluateRules([prompt('hold', 'require')], email('x'), 'allow')).toMatchObject({ decision: 'allow', heldBy: null })
  })

  it('lets a reviewed request through when an allow prompt covers it, unless a require prompt holds it', async () => {
    const rules = [prompt('pass', 'allow'), prompt('hold', 'require')]
    answering(() => 0.01)
    expect(await evaluateRules(rules, email('x'), 'review')).toMatchObject({ decision: 'allow', allowedBy: { ruleId: 'pass' } })
    answering((instructions) => (instructions.includes('<hold>') ? 0.99 : 0.01))
    const held = await evaluateRules(rules, email('x'), 'review')
    expect(held).toMatchObject({ decision: 'review', allowedBy: null, heldBy: { ruleId: 'hold' } })
    expect(ran(held)).toEqual(['hold:false'])
  })

  it('asks no model when code already decided', async () => {
    const held = await evaluateRules([prompt('p', 'require'), code('c', 'require', '() => false')], email('x'), 'allow')
    expect(ran(held)).toEqual(['c:false'])
    const allowed = await evaluateRules([prompt('p', 'allow'), code('c', 'allow', '() => true')], email('x'), 'review')
    expect(ran(allowed)).toEqual(['c:true'])
    await evaluateRules([prompt('p', 'allow')], email('x'), 'allow')
    expect(decide).not.toHaveBeenCalled()
  })

  it('does not count waiting for the model towards the time for code', async () => {
    answering(() => 0)
    const answer = decide.getMockImplementation()!
    decide.mockImplementation(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 120))
      return answer(request)
    })
    const result = await evaluateRules([prompt('hold', 'require'), code('c', 'allow', '() => true')], email('x'), 'review', { budgetMs: 100 })
    expect(ran(result)).toEqual(['hold:true', 'c:true'])
  })

  it('sends the request to review without asking when the tool changed', async () => {
    const rule: ActiveRule = { ...prompt('p', 'allow'), kind: 'mcp', patterns: ['send'], toolSchemaHash: 'old' }
    const result = await evaluateRules([rule], buildMcpRuleInput({ tool: 'send', args: {} }), 'review', { currentToolSchemaHash: () => 'new' })
    expect(ran(result)).toEqual(['p:schema_changed'])
    expect(decide).not.toHaveBeenCalled()
  })
})

describe('validating a prompt', () => {
  const text = (body: string) => ({ ...SEND, body: { text: body } })
  const draft: RuleDraft = {
    kind: 'api', effect: 'require', description: 'No financials', patterns: ['POST /gmail/v1/users/*/messages/send'],
    prompt: 'Emails with financial figures',
    tests: [
      { name: 'figure', input: text('Revenue was $4.2M'), expect: false },
      { name: 'lunch', input: text('Lunch at 12?'), expect: true },
    ],
  }

  it('runs the tests on the model and reports them in order', async () => {
    answering((_, state) => (state.includes('$') ? 0.99 : 0.01))
    const report = await validateRuleDraft(draft, { toolkit: 'gmail' })
    expect(report.errors).toEqual([])
    expect(report.testResults.map((r) => [r.name, r.passed, r.outcome.result])).toEqual([['figure', true, 'false'], ['lunch', true, 'true']])
    expect(report.coverage).toHaveLength(1)
  })

  it('counts an unsure answer as review', async () => {
    answering(() => 0.6)
    const report = await validateRuleDraft(draft)
    expect(report.testResults.map((r) => r.passed)).toEqual([true, false])
    expect(report.errors).toEqual(['1 of 2 test cases failed.'])
    expect(report.testResults[1].outcome).toEqual({ result: 'unsure', detail: '40% sure it is fine (decision model)' })
  })

  it('stops at the first test no model answers', async () => {
    decide.mockRejectedValue(new Error('down'))
    const tests = Array.from({ length: MAX_PROMPT_TESTS }, (_, i) => ({ ...draft.tests[i % 2], name: `case ${i}` }))
    const report = await validateRuleDraft({ ...draft, tests })
    expect(report.ok).toBe(false)
    expect(report.errors).toContain('Validation stopped at "case 0": no model could be reached.')
    expect(decide.mock.calls.length).toBeLessThanOrEqual(5)
    expect(report.testResults.some((r) => r.passed)).toBe(false)
  })

  it('asks nothing for a draft that is wrong before any test', async () => {
    const tooMany = Array.from({ length: MAX_PROMPT_TESTS + 1 }, (_, i) => ({ ...draft.tests[i % 2], name: `case ${i}` }))
    expect((await validateRuleDraft({ ...draft, tests: tooMany })).errors).toEqual([expect.stringContaining('At most 20 test cases')])
    expect((await validateRuleDraft({ ...draft, prompt: ' ' })).errors).toEqual(['The prompt is empty.'])
    expect((await validateRuleDraft({ ...draft, prompt: 'x'.repeat(4_001) })).errors).toEqual(['The prompt must be under 4,000 characters.'])
    expect(decide).not.toHaveBeenCalled()
  })

  it('fails a test that never reaches the rule', async () => {
    answering(() => 0.99)
    const report = await validateRuleDraft({ ...draft, tests: [draft.tests[0], { name: 'draft', input: { ...draft.tests[1].input, path: '/gmail/v1/users/me/drafts' }, expect: true }] })
    expect(report.testResults[1]).toMatchObject({ passed: false, error: expect.stringMatching(/matches none of the rule's patterns/) })
  })
})
