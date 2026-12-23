/**
 * When a person sends an agent a message, ask the decision model whether a
 * skill the agent has not installed is the job being asked for. When one is,
 * the session is sent a note (`skill-suggestion-note.ts`) and the agent
 * decides what to do with it.
 *
 * Why the host asks: an agent's context lists only its installed skills, and
 * the tool that searches the skillsets is deferred, so agents given ordinary
 * work never looked for a skill (SUP-2100: 0 searches in 65 runs, against 18
 * installs on 18 notes). The host already holds the skillsets and the decision
 * model.
 *
 * Nothing here holds a message back or fails it. Waiting for the decision cost
 * every message about a third of a second, so the message goes as written and
 * the note follows it into the turn it started: the agent reads it after its
 * first step. An agent that has already finished is told then, in a short
 * turn of its own.
 */
import { randomUUID } from 'crypto'
import { z } from 'zod'
import { agents } from '@shared/lib/agent-actor'
import type { AgentActor, DeliverRequest } from '@shared/lib/agent-actor/types'
import { appState, defineNamespace } from '@shared/lib/app-state'
import { getSettings, type AppSettings } from '@shared/lib/config/settings'
import { automatedSender } from '@shared/lib/container/types'
import { configuredDecisionProviderFrom } from '@shared/lib/decision'
import { captureException } from '@shared/lib/error-reporting'
import { cachedInstallableSkills, rememberInstallableSkills } from '@shared/lib/services/installable-skills-cache'
import { getDiscoverableSkills } from '@shared/lib/services/skillset-service'
import type { DiscoverableSkill, SkillsetConfig } from '@shared/lib/types/skillset'
import { isSystemMessageText } from '@shared/lib/utils/system-message'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { buildSkillSuggestionNote, buildSkillSuggestionNoteForFinishedJob, type SuggestedSkill } from './skill-suggestion-note'
import { SUGGEST_SKILL_MAX_SKILLS, suggestSkill } from './suggest-skill'

/** A session's suggestions are forgotten this long after they were made. */
const SUGGESTED_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** The skills already suggested in a session, so one the agent passed over is not pressed on it with every message. */
const suggestedInSession = defineNamespace({
  name: 'auto-skill:suggested',
  consistency: 'strong',
  schema: z.literal(true),
  expiry: { ttlMs: SUGGESTED_TTL_MS, onUpdate: 'keep' },
})
const suggestedKey = (agentSlug: string, sessionId: string, skill: Pick<SuggestedSkill, 'skillsetId' | 'path'>) =>
  suggestedInSession.key(agentSlug, sessionId, skill.skillsetId, skill.path)

/** A note waiting in a running turn, by its message id, with what it takes to send it again. */
const queuedNote = defineNamespace({
  name: 'auto-skill:queued-note',
  consistency: 'strong',
  schema: z.object({ name: z.string(), description: z.string(), skillsetId: z.string(), path: z.string() }),
  expiry: { ttlMs: SUGGESTED_TTL_MS, onUpdate: 'keep' },
})

/**
 * The skill to point out for this message, or null. `text` is the message as
 * the person sent it; what is judged is their own words, without the blocks
 * the app adds (sender, attachments, notes for the agent). `settings`: the
 * caller's read of them, when it has one. Never rejects, and bounded by the
 * decision provider's own timeout: callers start it and send the message
 * without waiting.
 */
export async function skillSuggestionForMessage(
  agentSlug: string,
  text: string,
  { settings }: { settings?: AppSettings } = {},
): Promise<DiscoverableSkill | null> {
  // A slash command or system notice is not a request for work.
  if (text.startsWith('/') || isSystemMessageText(text)) return null
  const request = parseUserMessageParts(text).text.trim()
  if (!request) return null
  try {
    const current = settings ?? await getSettings()
    const skillsets = current.skillsets ?? []
    // Checked before anything is read: this runs on every message a person sends, and a host
    // with no decision model or no skillset must not pay a file operation for it.
    if (skillsets.length === 0 || !configuredDecisionProviderFrom(current)) return null
    const skills = await installableSkills(agentSlug, skillsets)
    return skills.length > 0 ? await suggestSkill(request, skills, current) : null
  } catch (error) {
    captureException(error, { tags: { component: 'auto-skill', operation: 'suggest' }, level: 'warning' })
    return null
  }
}

/**
 * The skills the agent could install, without the ones it has: the agent
 * already sees those. Read from the skillsets' caches as they are (refreshing
 * them is the search's and the background sync's job) and kept, so that the
 * messages after the first read no file.
 */
async function installableSkills(agentSlug: string, skillsets: SkillsetConfig[]): Promise<DiscoverableSkill[]> {
  const kept = await cachedInstallableSkills(agentSlug)
  if (kept) return kept
  const skills = (await getDiscoverableSkills(agentSlug, skillsets)).slice(0, SUGGEST_SKILL_MAX_SKILLS)
  await rememberInstallableSkills(agentSlug, skills)
  return skills
}

/**
 * Tell a session about the skill found for a message that already went, once
 * `suggesting` settles. Each skill at most once per session. Never rejects.
 */
export async function followUpWithSkillSuggestion(
  messages: Pick<AgentActor['messages'], 'deliver'>,
  agentSlug: string,
  sessionId: string,
  suggesting: Promise<DiscoverableSkill | null>,
): Promise<void> {
  try {
    const skill = await suggesting
    // Claimed before it is sent: a note that may have gone is never sent twice.
    if (!skill || !(await appState().insertIfAbsent(suggestedKey(agentSlug, sessionId, skill), true)).inserted) return
    // An agent that has finished the job is told so, in a turn the note starts.
    await sendNote(messages, agentSlug, sessionId, skill, { content: buildSkillSuggestionNoteForFinishedJob(skill) })
  } catch (error) {
    captureException(error, { tags: { component: 'auto-skill', operation: 'follow-up' }, extra: { agentSlug, sessionId }, level: 'warning' })
  }
}

/**
 * A queued message of the session was discarded before the agent read it. If
 * it was a skill note, send it again: a person who types a reply instead of
 * answering the agent's question interrupts the turn the note waited in, and
 * their reply starts the turn it now joins. With no turn running (they pressed
 * Stop) nothing is sent, and the skill may be suggested again. Never rejects.
 */
export async function resendDiscardedSkillSuggestion({ agentSlug, sessionId, messageUuid }: { agentSlug: string; sessionId: string; messageUuid: string }): Promise<void> {
  try {
    const key = queuedNote.key(agentSlug, sessionId, messageUuid)
    const skill = (await appState().get(key))?.value
    if (!skill) return
    await appState().delete(key)
    const sent = await sendNote((await agents.require(agentSlug)).messages, agentSlug, sessionId, skill, 'skip')
    if (!sent) await appState().delete(suggestedKey(agentSlug, sessionId, skill))
  } catch (error) {
    captureException(error, { tags: { component: 'auto-skill', operation: 'resend' }, extra: { agentSlug, sessionId }, level: 'warning' })
  }
}

/**
 * Send the note into the turn that is running, where it leaves the agent's
 * open questions open. A note that waits in a turn is remembered under its
 * id until then, for `resendDiscardedSkillSuggestion`. False when nothing went.
 */
async function sendNote(
  messages: Pick<AgentActor['messages'], 'deliver'>,
  agentSlug: string,
  sessionId: string,
  skill: SuggestedSkill,
  whenIdle: DeliverRequest['whenIdle'],
): Promise<boolean> {
  const uuid = randomUUID()
  const key = queuedNote.key(agentSlug, sessionId, uuid)
  await appState().set(key, { name: skill.name, description: skill.description, skillsetId: skill.skillsetId, path: skill.path })
  const delivery = await messages.deliver({
    sessionId,
    content: buildSkillSuggestionNote(skill),
    uuid,
    whenIdle,
    keepOpenRequests: true,
    context: { sender: automatedSender('skill-suggestion') },
  })
  // Only a note that waits in a turn can be discarded from it.
  if (!(delivery.status === 'sent' && delivery.queued)) await appState().delete(key)
  return delivery.status !== 'skipped'
}
