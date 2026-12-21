/**
 * The note the host adds to a message when the decision model finds that a
 * skill the agent has not installed is the job being asked for
 * (`auto-skill/skill-suggestion.ts`). An agent is shown only the skills it has
 * installed, so without the note it does not know the skill exists and does
 * not search for one. The note is a suggestion: the agent decides whether the
 * skill fits, and installs it with its own tool under the usual permissions.
 *
 * Written last, after every block the composer adds, and lifted off again
 * before anything reads the message back, so the person never sees it.
 */
const MARKER = '[Skill suggestion:'
const TRAILING_NOTE = /(?:^|\n\n)\[Skill suggestion:[^\n]*\]\s*$/

/** What the note says about the skill: the fields the agent's install tool takes, and why it may fit. */
export interface SuggestedSkill {
  name: string
  description: string
  skillsetId: string
  /** The skill's path in its skillset's index. */
  path: string
}

/** A bracket or a line break in a skill's own text would end the note early. */
const inline = (value: string) => value.replace(/[[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()

/** `skill`: null when there is nothing to suggest, which leaves the message as it is. */
export function appendSkillSuggestionNote(message: string, skill: SuggestedSkill | null): string {
  if (!skill) return message
  const note = `${MARKER} the skill "${inline(skill.name)}" is not installed and may be the written procedure for this request: ${inline(skill.description)} ` +
    `If it fits, install it before you start with mcp__user-input__install_team_skill (skillset_id "${inline(skill.skillsetId)}", skill_path "${inline(skill.path)}"), ` +
    'then read and follow its SKILL.md. Ignore this note if it does not fit.]'
  return message ? `${message}\n\n${note}` : note
}

/** Lift the skill suggestion off the end of message text. */
export function parseSkillSuggestionNote(text: string): { cleanText: string; skillSuggested: boolean } {
  const match = TRAILING_NOTE.exec(text)
  if (!match) return { cleanText: text, skillSuggested: false }
  return { cleanText: text.slice(0, match.index).trimEnd(), skillSuggested: true }
}
