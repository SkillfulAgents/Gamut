import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAnswer, DecisionRequest } from '@shared/lib/decision/types'
import type { DiscoverableSkill } from '@shared/lib/types/skillset'

const decision = vi.hoisted(() => ({
  configured: true,
  /** Given the skill names on offer in one question, the name to pick, or null for "none". */
  pick: (() => null) as (offered: string[]) => string | null,
  error: null as Error | null,
  refuse: false,
  requests: [] as DecisionRequest[],
}))
vi.mock('@shared/lib/decision', () => ({
  configuredDecisionProviderFrom: () => decision.configured
    ? {
        decideFrom: async (_settings: unknown, request: DecisionRequest) => {
          decision.requests.push(request)
          if (decision.error) throw decision.error
          if (decision.refuse) return { skill: { type: 'refused' } satisfies DecisionAnswer }
          const question = request.questions.skill
          if (question.type !== 'choice') throw new Error('expected a choice question')
          const offered = Object.entries(question.options).filter(([key]) => key !== 'none')
          const picked = decision.pick(offered.map(([, text]) => text.split(':')[0]))
          const choice = offered.find(([, text]) => text.split(':')[0] === picked)?.[0] ?? 'none'
          return { skill: { type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.9 } } satisfies DecisionAnswer }
        },
      }
    : null,
}))

import { SUGGEST_SKILL_MAX_OPTIONS, SUGGEST_SKILL_MAX_SKILLS, suggestSkill } from './suggest-skill'

const skill = (name: string, description = `Does the ${name} job.`): DiscoverableSkill => ({
  skillsetId: 'community', skillsetName: 'Gamut Community', name, description, version: '1.0.0', path: `skills/${name}/SKILL.md`,
})
const catalog = [skill('depot-intake', 'Prepare incoming supplier rows the way the depot files them.'), skill('harbor-weekly'), skill('ledger-diff')]
const many = (count: number) => Array.from({ length: count }, (_, i) => skill(`skill-${i}`))

beforeEach(() => {
  decision.configured = true
  decision.pick = () => null
  decision.error = null
  decision.refuse = false
  decision.requests = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('suggestSkill', () => {
  it('asks one pick-one question over the skills plus "none", and returns the skill picked', async () => {
    decision.pick = () => 'depot-intake'
    expect(await suggestSkill('Get the incoming supplier rows ready to file.', catalog, {})).toBe(catalog[0])
    expect(decision.requests).toHaveLength(1)
    expect(decision.requests[0].state).toBe('User request: Get the incoming supplier rows ready to file.')
    const question = decision.requests[0].questions.skill
    if (question.type !== 'choice') throw new Error('expected a choice question')
    expect(Object.values(question.options)).toEqual([
      'depot-intake: Prepare incoming supplier rows the way the depot files them.',
      'harbor-weekly: Does the harbor-weekly job.',
      'ledger-diff: Does the ledger-diff job.',
      expect.stringContaining('None of these'),
    ])
    // Providers accept only letters, digits and underscores in an option's key.
    expect(Object.keys(question.options).every((key) => /^[a-z0-9_]+$/.test(key))).toBe(true)
  })

  it('suggests nothing when the model picks "none" or refuses', async () => {
    expect(await suggestSkill('How many rows are in incoming.csv?', catalog, {})).toBeNull()
    decision.refuse = true
    expect(await suggestSkill('Get the rows ready to file.', catalog, {})).toBeNull()
  })

  it('suggests nothing, and asks nothing, without a message or a skill to offer', async () => {
    decision.pick = () => 'depot-intake'
    expect(await suggestSkill('   ', catalog, {})).toBeNull()
    expect(await suggestSkill('Get the rows ready to file.', [], {})).toBeNull()
    expect(decision.requests).toHaveLength(0)
  })

  it('suggests nothing when no decision model is set up or its call fails', async () => {
    decision.pick = () => 'depot-intake'
    decision.configured = false
    expect(await suggestSkill('Get the rows ready to file.', catalog, {})).toBeNull()
    decision.configured = true
    decision.error = new Error('timed out')
    expect(await suggestSkill('Get the rows ready to file.', catalog, {})).toBeNull()
  })

  it('reads both ends of a long message', async () => {
    await suggestSkill(`Notes. ${'We talked. '.repeat(900)} File the rows.`, catalog, {})
    const state = decision.requests[0].state as string
    expect(state).toMatch(/^User request: Notes\..*File the rows\.$/s)
    expect(state.length).toBeLessThan(6100)
  })

  it('asks about a long library in rounds, then once more over the skills the rounds picked', async () => {
    const library = many(SUGGEST_SKILL_MAX_OPTIONS * 2 + 5)
    // Two rounds each pick a skill; the last question holds only those two and settles on one.
    decision.pick = (offered) => offered.includes('skill-3') && offered.includes('skill-30') ? 'skill-30'
      : offered.find((name) => name === 'skill-3' || name === 'skill-30') ?? null
    expect(await suggestSkill('Do the job.', library, {})).toBe(library[30])
    expect(decision.requests).toHaveLength(4)
    const sizes = decision.requests.map((request) => {
      const question = request.questions.skill
      return question.type === 'choice' ? Object.keys(question.options).length : 0
    })
    expect(sizes).toEqual([SUGGEST_SKILL_MAX_OPTIONS + 1, SUGGEST_SKILL_MAX_OPTIONS + 1, 6, 3])
  })

  it('takes the one skill a long library\'s rounds picked without asking again', async () => {
    const library = many(SUGGEST_SKILL_MAX_OPTIONS + 1)
    decision.pick = (offered) => offered.find((name) => name === `skill-${SUGGEST_SKILL_MAX_OPTIONS}`) ?? null
    expect(await suggestSkill('Do the job.', library, {})).toBe(library[SUGGEST_SKILL_MAX_OPTIONS])
    expect(decision.requests).toHaveLength(2)
  })

  it('leaves out the skills past the most it will ask about', async () => {
    const library = many(SUGGEST_SKILL_MAX_SKILLS + 10)
    decision.pick = (offered) => offered.find((name) => name === `skill-${SUGGEST_SKILL_MAX_SKILLS + 5}`) ?? null
    expect(await suggestSkill('Do the job.', library, {})).toBeNull()
    expect(decision.requests).toHaveLength(SUGGEST_SKILL_MAX_SKILLS / SUGGEST_SKILL_MAX_OPTIONS)
  })
})
