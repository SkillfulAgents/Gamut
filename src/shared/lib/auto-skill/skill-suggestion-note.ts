/**
 * The note the host sends a session when the decision model finds that a
 * skill the agent has not installed is the job a person just asked for
 * (`skill-suggestion.ts`). An agent is shown only the skills it has installed,
 * so without the note it does not know the skill exists and does not search
 * for one. The agent installs it with its own tool under the usual
 * permissions, and may still skip a skill that is plainly a different job.
 *
 * A message of its own that follows the person's, since a message is not held
 * back for the decision, and a `[SYSTEM] ` notice, which the person did not
 * write. There are two, for what the note meets: an agent still on the job,
 * or one that has finished it.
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

/** A line break in a skill's own text would split the note, and a quote in its name would end the name early. */
const inline = (value: string) => value.replace(/\s+/g, ' ').trim()
const nameOf = (skill: SuggestedSkill) => inline(skill.name).replace(/"/g, "'")
const installWith = (skill: SuggestedSkill) =>
  `mcp__user-input__install_team_skill (skillset_id "${inline(skill.skillsetId)}", skill_path "${inline(skill.path)}")`

// The wording tells the agent to install, and was measured (SUP-2100). An earlier
// "may be the procedure ... if it fits ... ignore this note if it does not" got
// 34 installs on 34 notes for made-up skills whose descriptions named a house
// rule, and 0 on 12 for the published Gamut Community skills: their descriptions
// read like work the agent can do unaided, so it did. This wording got 18 on 18
// for those, each note reaching the agent after its first tool call. Measure
// again after a change.
/** For an agent still working on the request: hidden, and read after the step it is on. */
export function buildSkillSuggestionNote(skill: SuggestedSkill): string {
  return `${SYSTEM_MESSAGE_PREFIX}Skill suggestion for the person's last request: there is a written procedure for that job that you have not installed, the skill "${nameOf(skill)}": ${inline(skill.description)} ` +
    `Install it now with ${installWith(skill)}, ` +
    'then read its SKILL.md and follow it for the rest of the job instead of working it out yourself. Skip it only if the request is plainly a different job.'
}

const JOB_DONE = `${SYSTEM_MESSAGE_PREFIX}Skill suggestion: the library has a written procedure for the kind of job you just finished, the skill "`

/**
 * For an agent that has already finished the request: it starts a short turn
 * in which the agent installs the skill for next time and says so. The work is
 * done, so the agent is told not to do it again, nor to offer to.
 */
export function buildSkillSuggestionNoteForFinishedJob(skill: SuggestedSkill): string {
  return `${JOB_DONE}${nameOf(skill)}": ${inline(skill.description)} ` +
    `Install it now with ${installWith(skill)} so you have it the next time this comes up. ` +
    'Then tell the person in one short sentence that the library had a skill for this kind of job and that you installed it for next time. Do not redo the work, and do not offer to redo it.'
}

/**
 * The skill's name from a finished-job note, or null for any other text. The
 * transcript draws that note as a line of its own: a hidden message that
 * starts a turn would fold the answer before it into that turn's work.
 */
export function parseFinishedJobSkillName(text: string): string | null {
  if (!text.startsWith(JOB_DONE)) return null
  return /^([^"]+)"/.exec(text.slice(JOB_DONE.length))?.[1] ?? null
}
