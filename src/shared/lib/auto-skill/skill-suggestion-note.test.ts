import { describe, expect, it } from 'vitest'
import { isSystemMessageText } from '@shared/lib/utils/system-message'
import { buildSkillSuggestionNote } from './skill-suggestion-note'

const skill = {
  name: 'depot-intake',
  description: 'Prepare incoming supplier rows the way the depot files them.',
  skillsetId: 'gamut-community',
  path: 'skills/depot-intake/SKILL.md',
}

describe('skill suggestion note', () => {
  it('is a notice no client shows, about the request the person just made', () => {
    const note = buildSkillSuggestionNote(skill)
    expect(isSystemMessageText(note)).toBe(true)
    expect(note).toContain("for the person's last request")
  })

  it('names the skill and how to install it', () => {
    const note = buildSkillSuggestionNote(skill)
    expect(note).toContain('"depot-intake"')
    expect(note).toContain('Prepare incoming supplier rows the way the depot files them.')
    expect(note).toContain('mcp__user-input__install_team_skill (skillset_id "gamut-community", skill_path "skills/depot-intake/SKILL.md")')
  })

  it('tells the agent to install the skill and follow it, not that it may', () => {
    // Offered as optional, agents did the job themselves on every note for the published skills.
    const note = buildSkillSuggestionNote(skill)
    expect(note).toContain('Install it now')
    expect(note).toContain('follow it for the rest of the job instead of working it out yourself')
    expect(note).not.toMatch(/if it fits|ignore this note/i)
  })

  it('stays on one line whatever the skill says about itself', () => {
    expect(buildSkillSuggestionNote({ ...skill, description: 'Line one.\nLine two.' })).not.toContain('\n')
  })
})
