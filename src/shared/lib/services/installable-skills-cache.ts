/**
 * The skills each agent could install, as last listed. Listing them reads the
 * agent's skills folder and every skillset's cache, and the skill suggestion
 * (`auto-skill/skill-suggestion.ts`) wants the list for every message a person
 * sends. In AppState, so a host that serves its tenant from many short-lived
 * processes lists once, not once per process.
 */
import { z } from 'zod'
import { appState, defineNamespace } from '@shared/lib/app-state'
import type { DiscoverableSkill } from '@shared/lib/types/skillset'

// An install made through the host clears the entry at once. Everything else
// that changes the list is seen within this long: a skill the agent wrote or
// removed in its own workspace, a skillset added, removed or refreshed. A stale
// entry costs one suggestion that is late or that the agent finds installed.
const KEPT_MS = 10 * 60_000
// An empty list most often means a skillset that is not downloaded yet (a new host, before
// anyone opened an agent), so it is asked again soon: its skills should not wait ten minutes.
const EMPTY_KEPT_MS = 60_000

const installableSkills = defineNamespace({
  name: 'cache:installable-skills',
  consistency: 'eventual',
  schema: z.array(z.object({
    skillsetId: z.string(),
    skillsetName: z.string(),
    name: z.string(),
    description: z.string(),
    version: z.string(),
    path: z.string(),
  })),
  expiry: { ttlMs: KEPT_MS, onUpdate: 'reset' },
})

/** The agent's list, or undefined when none is kept. AppState failing reads as none: the skills are listed. */
export async function cachedInstallableSkills(agentSlug: string): Promise<DiscoverableSkill[] | undefined> {
  try {
    return (await appState().get(installableSkills.key(agentSlug)))?.value
  } catch (error) {
    console.warn(`[skillsets] Could not read the installable skills kept for ${agentSlug}:`, error)
    return undefined
  }
}

export async function rememberInstallableSkills(agentSlug: string, skills: DiscoverableSkill[]): Promise<void> {
  try {
    await appState().set(installableSkills.key(agentSlug), skills, skills.length > 0 ? {} : { expiry: { ttlMs: EMPTY_KEPT_MS } })
  } catch (error) {
    console.warn(`[skillsets] Could not keep the installable skills of ${agentSlug}:`, error)
  }
}

/** For a change to what the agent has installed: its next list is read afresh. */
export async function forgetInstallableSkills(agentSlug: string): Promise<void> {
  try {
    await appState().delete(installableSkills.key(agentSlug))
  } catch (error) {
    console.warn(`[skillsets] Could not forget the installable skills kept for ${agentSlug}:`, error)
  }
}
