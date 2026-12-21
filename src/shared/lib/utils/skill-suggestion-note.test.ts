import { describe, expect, it } from 'vitest'
import { appendComputerUseNote } from './computer-use-note'
import { appendSkillSuggestionNote, parseSkillSuggestionNote } from './skill-suggestion-note'

const skill = {
  name: 'depot-intake',
  description: 'Prepare incoming supplier rows the way the depot files them.',
  skillsetId: 'gamut-community',
  path: 'skills/depot-intake/SKILL.md',
}

describe('skill suggestion note', () => {
  it('names the skill and how to install it, after everything else in the message', () => {
    const sent = appendSkillSuggestionNote(appendComputerUseNote('Get the rows ready to file.'), skill)
    expect(sent).toMatch(/^Get the rows ready to file\.\n\n\[Computer use:[^\n]*\]\n\n\[Skill suggestion: [^\n]*\]$/)
    const note = sent.slice(sent.lastIndexOf('[Skill suggestion:'))
    expect(note).toContain('"depot-intake"')
    expect(note).toContain('Prepare incoming supplier rows the way the depot files them.')
    expect(note).toContain('mcp__user-input__install_team_skill')
    expect(note).toContain('skillset_id "gamut-community"')
    expect(note).toContain('skill_path "skills/depot-intake/SKILL.md"')
  })

  it('keeps the note on one line whatever the skill says about itself', () => {
    const sent = appendSkillSuggestionNote('Do it.', { ...skill, description: 'Line one.\nLine two [draft].' })
    expect(sent.split('\n\n')).toHaveLength(2)
    expect(parseSkillSuggestionNote(sent)).toEqual({ cleanText: 'Do it.', skillSuggested: true })
  })

  it('leaves the message as it is when there is nothing to suggest', () => {
    expect(appendSkillSuggestionNote('Do it.', null)).toBe('Do it.')
  })

  it('lifts the note back off', () => {
    expect(parseSkillSuggestionNote(appendSkillSuggestionNote('Do it.', skill))).toEqual({ cleanText: 'Do it.', skillSuggested: true })
    expect(parseSkillSuggestionNote(`${appendSkillSuggestionNote('Do it.', skill)}\n`)).toEqual({ cleanText: 'Do it.', skillSuggested: true })
  })

  it('leaves a message without the note, or quoting one mid-text, as it is', () => {
    expect(parseSkillSuggestionNote('Do it.')).toEqual({ cleanText: 'Do it.', skillSuggested: false })
    const quoted = `${appendSkillSuggestionNote('look at this', skill)}\n\nwhat does it mean?`
    expect(parseSkillSuggestionNote(quoted)).toEqual({ cleanText: quoted, skillSuggested: false })
  })
})
