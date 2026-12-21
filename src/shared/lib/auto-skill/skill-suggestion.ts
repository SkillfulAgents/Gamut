/**
 * Before a person's message reaches an agent, ask the decision model whether a
 * skill the agent has not installed is the job being asked for. When one is,
 * the caller adds a note to the message (`utils/skill-suggestion-note.ts`) and
 * the agent decides what to do with it.
 *
 * Why the host asks: an agent's context lists only its installed skills, and
 * the tool that searches the skillsets is deferred, so agents given ordinary
 * work never looked for a skill (SUP-2100: 0 searches in 65 runs, against 34
 * installs on 34 notes). The host already holds the skillsets and the decision
 * model.
 *
 * Nothing here can hold a message back or fail it: no decision model, no
 * skill to offer, a slow or failed call all mean the message goes as written.
 */
import { z } from 'zod'
import { appState, defineNamespace } from '@shared/lib/app-state'
import { getSettings, type AppSettings } from '@shared/lib/config/settings'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'
import { captureException } from '@shared/lib/error-reporting'
import { cachedInstallableSkills, rememberInstallableSkills } from '@shared/lib/services/installable-skills-cache'
import { getDiscoverableSkills } from '@shared/lib/services/skillset-service'
import type { DiscoverableSkill, SkillsetConfig } from '@shared/lib/types/skillset'
import { isSystemMessageText } from '@shared/lib/utils/system-message'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { SUGGEST_SKILL_MAX_SKILLS, suggestSkill } from './suggest-skill'

/**
 * How long a message waits for the suggestion. A decision takes a few tenths
 * of a second; the provider's own timeout is far longer than a person should
 * wait to see their message sent.
 */
export const SKILL_SUGGESTION_DEADLINE_MS = 1500

/** A session's suggestions are forgotten this long after they were made. */
const SUGGESTED_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** The skills already suggested in a session, so one the agent passed over is not pressed on it with every message. */
const suggestedInSession = defineNamespace({
  name: 'auto-skill:suggested',
  consistency: 'strong',
  schema: z.literal(true),
  expiry: { ttlMs: SUGGESTED_TTL_MS, onUpdate: 'keep' },
})

/**
 * The skill to point out with this message, or null. `text` is the message as
 * the person sent it; what is judged is their own words, without the blocks
 * the app adds (sender, attachments, notes for the agent). `settings`: the
 * caller's read of them, when it has one. Never throws.
 */
export async function skillSuggestionForMessage(
  agentSlug: string,
  text: string,
  { settings, deadlineMs = SKILL_SUGGESTION_DEADLINE_MS }: { settings?: AppSettings; deadlineMs?: number } = {},
): Promise<DiscoverableSkill | null> {
  // A slash command or system notice is not a request for work.
  if (text.startsWith('/') || isSystemMessageText(text)) return null
  const request = parseUserMessageParts(text).text.trim()
  if (!request) return null
  const suggestion = (async () => {
    const current = settings ?? await getSettings()
    const skillsets = current.skillsets ?? []
    // Checked before anything is read: this runs on every message a person sends, and a host
    // with no decision model or no skillset must not pay a file operation for it.
    if (skillsets.length === 0 || !configuredDecisionProviderFrom(current)) return null
    const skills = await installableSkills(agentSlug, skillsets)
    return skills.length > 0 ? suggestSkill(request, skills, current) : null
  })()
  try {
    const suggested = await beforeDeadline(suggestion, deadlineMs)
    if (suggested !== LATE) return suggested
    // Said aloud: a late answer looks exactly like "no skill fits" to everyone downstream.
    console.warn(`[auto-skill] No skill suggestion for ${agentSlug} within ${deadlineMs} ms: the message went without one`)
    return null
  } catch (error) {
    captureException(error, { tags: { component: 'auto-skill', operation: 'suggest' }, level: 'warning' })
    return null
  }
}

/**
 * The skills the agent could install, without the ones it has: the agent
 * already sees those. Read from the skillsets' caches as they are (refreshing
 * them is the search's and the background sync's job) and kept, so that the
 * messages after the first read no file. An empty list is kept too.
 */
async function installableSkills(agentSlug: string, skillsets: SkillsetConfig[]): Promise<DiscoverableSkill[]> {
  const kept = await cachedInstallableSkills(agentSlug)
  if (kept) return kept
  const skills = (await getDiscoverableSkills(agentSlug, skillsets)).slice(0, SUGGEST_SKILL_MAX_SKILLS)
  await rememberInstallableSkills(agentSlug, skills)
  return skills
}

/** For a message to a session that exists: as above, and each skill at most once per session. */
export async function skillSuggestionForSessionMessage(agentSlug: string, sessionId: string, text: string): Promise<DiscoverableSkill | null> {
  const skill = await skillSuggestionForMessage(agentSlug, text)
  if (!skill) return null
  try {
    return (await claimSkillSuggestion(agentSlug, sessionId, skill)) ? skill : null
  } catch (error) {
    captureException(error, { tags: { component: 'auto-skill', operation: 'claim' }, level: 'warning' })
    return null
  }
}

/**
 * Record that the session was pointed at the skill. True the first time, false
 * when it already was. A session's first message is claimed after the session
 * exists, since its id is not known before.
 */
export async function claimSkillSuggestion(agentSlug: string, sessionId: string, skill: Pick<DiscoverableSkill, 'skillsetId' | 'path'>): Promise<boolean> {
  const claim = await appState().insertIfAbsent(suggestedInSession.key(agentSlug, sessionId, skill.skillsetId, skill.path), true)
  return claim.inserted
}

const LATE = Symbol('late')

/** The work's result, or `LATE` once `ms` have passed. The work is not cancelled, only no longer waited for. */
function beforeDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  const deadline = AbortSignal.timeout(ms)
  const late = new Promise<typeof LATE>((resolve) => deadline.addEventListener('abort', () => resolve(LATE), { once: true }))
  return Promise.race([work, late])
}
