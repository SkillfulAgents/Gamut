import { judgedText } from '@shared/lib/auto-model/suggest-tier-schema'
import type { AppSettings } from '@shared/lib/config/settings'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'
import type { DiscoverableSkill } from '@shared/lib/types/skillset'

/** The most skills one question offers, to keep the request inside every provider's limits. */
export const SUGGEST_SKILL_MAX_OPTIONS = 20
/** The most skills asked about for one message. A longer library is cut here, in the order given. */
export const SUGGEST_SKILL_MAX_SKILLS = 100
const DESCRIPTION_MAX_CHARS = 300

// The wording was measured on made-up requests and skills (SUP-2100): with 13
// skills on offer, GPT-6 Luna Decisions was right on 34 of 36 decisions and
// Jev on 36 of 36, and neither flagged a lookup on a skill's own files. A
// yes/no question per skill did not work: unrelated skills scored high.
// Measure again after a change.
const QUESTION = 'A team has written procedures for some jobs. Which one is the job the user is asking the assistant to do?'
const NONE = 'none'
const NONE_OPTION = 'None of these procedures is the job being asked for, or the request is a quick question or lookup.'

/**
 * The skill whose job a message asks for, among skills the agent could
 * install, or null when the decision model picks none, is not set up, refuses
 * or fails. No word lists: the model judges the request against each skill's
 * own description. No summarizer fallback: this runs on every message, and a
 * general model would hold each one back far longer.
 *
 * A library too long for one question is asked about in rounds, each with its
 * own "none", and the skills the rounds picked are then asked about together.
 */
export async function suggestSkill(
  message: string,
  skills: DiscoverableSkill[],
  settings: Pick<AppSettings, 'decision' | 'apiKeys' | 'platformAuth'>,
): Promise<DiscoverableSkill | null> {
  const request = judgedText(message)
  const offered = skills.slice(0, SUGGEST_SKILL_MAX_SKILLS)
  if (!request || offered.length === 0) return null
  const provider = configuredDecisionProviderFrom(settings)
  if (!provider) return null

  const pickAmong = async (candidates: DiscoverableSkill[]): Promise<DiscoverableSkill | null> => {
    // Providers accept only letters, digits and underscores in an option's key, and a skill's name may hold more.
    const byKey = new Map(candidates.map((skill, index) => [`skill_${index}`, skill]))
    const options = Object.fromEntries([...byKey].map(([key, skill]) => [key, describe(skill)]))
    const answers = await provider.decideFrom(settings, {
      state: `User request: ${request}`,
      questions: { skill: { type: 'choice', instructions: QUESTION, options: { ...options, [NONE]: NONE_OPTION } } },
    })
    const answer = answers.skill
    return answer?.type === 'choice' ? byKey.get(answer.choice) ?? null : null
  }

  try {
    if (offered.length <= SUGGEST_SKILL_MAX_OPTIONS) return await pickAmong(offered)
    const rounds: DiscoverableSkill[][] = []
    for (let start = 0; start < offered.length; start += SUGGEST_SKILL_MAX_OPTIONS) {
      rounds.push(offered.slice(start, start + SUGGEST_SKILL_MAX_OPTIONS))
    }
    const picked = (await Promise.all(rounds.map(pickAmong))).filter((skill) => skill !== null)
    return picked.length > 1 ? await pickAmong(picked) : picked[0] ?? null
  } catch (error) {
    console.warn('[auto-skill] Skill suggestion failed:', error instanceof Error ? error.message : error)
    return null
  }
}

function describe(skill: DiscoverableSkill): string {
  return `${skill.name}: ${skill.description.trim().slice(0, DESCRIPTION_MAX_CHARS)}`
}
