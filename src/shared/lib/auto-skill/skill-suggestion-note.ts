/**
 * The note the host sends a session when the decision model finds that a
 * skill the agent has not installed is the job a person just asked for
 * (`skill-suggestion.ts`). An agent is shown only the skills it has installed,
 * so without the note it does not know the skill exists and does not search
 * for one. The agent installs it with its own tool under the usual
 * permissions, and may still skip a skill that is plainly a different job.
 *
 * A message of its own that follows the person's, since a message is not held
 * back for the decision, and a `[SYSTEM] ` notice, so no client shows it.
 */
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'

/** What the note says about the skill: the fields the agent's install tool takes, and why it may fit. */
export interface SuggestedSkill {
  name: string
  description: string
  skillsetId: string
  /** The skill's path in its skillset's index. */
  path: string
}

/** A line break in a skill's own text would split the note. */
const inline = (value: string) => value.replace(/\s+/g, ' ').trim()

// The wording tells the agent to install, and was measured (SUP-2100). An earlier
// "may be the procedure ... if it fits ... ignore this note if it does not" got
// 34 installs on 34 notes for made-up skills whose descriptions named a house
// rule, and 0 on 12 for the published Gamut Community skills: their descriptions
// read like work the agent can do unaided, so it did. This wording got 18 on 18
// for those, each note reaching the agent after its first tool call. Measure
// again after a change.
export function buildSkillSuggestionNote(skill: SuggestedSkill): string {
  return `${SYSTEM_MESSAGE_PREFIX}Skill suggestion for the person's last request: ` +
    `there is a written procedure for that job that you have not installed, the skill "${inline(skill.name)}": ${inline(skill.description)} ` +
    `Install it now with mcp__user-input__install_team_skill (skillset_id "${inline(skill.skillsetId)}", skill_path "${inline(skill.path)}"), ` +
    'then read its SKILL.md and follow it for the rest of the job instead of working it out yourself. Skip it only if the request is plainly a different job.'
}
