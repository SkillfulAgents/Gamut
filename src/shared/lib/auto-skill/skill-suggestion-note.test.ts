import { describe, expect, it } from 'vitest'
import { isSystemMessageText } from '@shared/lib/utils/system-message'
import { buildSkillSuggestionNote, buildSkillSuggestionNoteForFinishedJob, parseFinishedJobSkillName } from './skill-suggestion-note'

const skill = {
  name: 'depot-intake',
  description: 'Prepare incoming supplier rows the way the depot files them.',
  skillsetId: 'gamut-community',
  path: 'skills/depot-intake/SKILL.md',
}

describe.each([
  ['for an agent still on the job', buildSkillSuggestionNote],
  ['for an agent that has finished the job', buildSkillSuggestionNoteForFinishedJob],
])('skill suggestion note %s', (_when, build) => {
  it('is a system notice, not something the person wrote', () => {
    expect(isSystemMessageText(build(skill))).toBe(true)
  })

  it('names the skill and how to install it', () => {
    const note = build(skill)
    expect(note).toContain('the skill "depot-intake": Prepare incoming supplier rows the way the depot files them.')
    expect(note).toContain('Install it now with mcp__user-input__install_team_skill (skillset_id "gamut-community", skill_path "skills/depot-intake/SKILL.md")')
  })

  it('stays on one line whatever the skill says about itself', () => {
    expect(build({ ...skill, description: 'Line one.\nLine two.' })).not.toContain('\n')
  })
})

describe('skill suggestion note for an agent still on the job', () => {
  it('tells the agent to install the skill and follow it, not that it may', () => {
    // Offered as optional, agents did the job themselves on every note for the published skills.
    const note = buildSkillSuggestionNote(skill)
    expect(note).toContain("for the person's last request")
    expect(note).toContain('follow it for the rest of the job instead of working it out yourself')
    expect(note).not.toMatch(/if it fits|ignore this note/i)
  })

  it('is not taken for a finished-job note', () => {
    expect(parseFinishedJobSkillName(buildSkillSuggestionNote(skill))).toBeNull()
  })
})

describe('skill suggestion note for an agent that has finished the job', () => {
  it('has the agent install it for next time and say so, without doing the work again', () => {
    const note = buildSkillSuggestionNoteForFinishedJob(skill)
    expect(note).toContain('so you have it the next time this comes up')
    expect(note).toContain('tell the person in one short sentence')
    expect(note).toContain('Do not redo the work, and do not offer to redo it.')
  })

  it('gives its skill name back, for the line the transcript draws', () => {
    expect(parseFinishedJobSkillName(buildSkillSuggestionNoteForFinishedJob(skill))).toBe('depot-intake')
    expect(parseFinishedJobSkillName(buildSkillSuggestionNoteForFinishedJob({ ...skill, name: 'the "depot" intake' }))).toBe("the 'depot' intake")
    expect(parseFinishedJobSkillName('[SYSTEM] A scheduled wake-up fired.')).toBeNull()
    expect(parseFinishedJobSkillName('the skill "depot-intake"')).toBeNull()
  })
})
