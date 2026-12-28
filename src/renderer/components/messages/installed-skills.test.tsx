// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { buildSkillSuggestionNote, buildSkillSuggestionNoteForFinishedJob } from '@shared/lib/auto-skill/skill-suggestion-note'
import { createAssistantMessage, createToolCall, createUserMessage } from '@renderer/test/factories'
import { InstalledSkills, collectTurnInstalledSkills } from './installed-skills'

const skill = { name: 'monitor-changes', description: 'Compare two exports.', skillsetId: 'community', path: 'skills/monitor-changes/SKILL.md' }

function install(id: string, name: string, failed = false) {
  return createToolCall({
    id,
    name: 'mcp__user-input__install_team_skill',
    input: { skillset_id: 'community', skill_path: `skills/${name}/SKILL.md` },
    result: failed ? 'Failed to install skill: No such skill to install' : `Installed "${name}". Read /workspace/.claude/skills/${name}/SKILL.md and follow it.`,
    isError: failed,
  })
}

describe('collectTurnInstalledSkills', () => {
  it('lists the skill a turn installed under the turn\'s last message, though the note that led to it joined mid-turn', () => {
    const skills = collectTurnInstalledSkills([
      createUserMessage({ content: { text: 'Compare the two exports' } }),
      createAssistantMessage({ id: 'first-step', toolCalls: [createToolCall({ id: 'tc-1', name: 'Bash' })] }),
      createUserMessage({ content: { text: buildSkillSuggestionNote(skill) }, queued: true }),
      createAssistantMessage({ id: 'install-step', toolCalls: [install('tc-2', 'monitor-changes')] }),
      createAssistantMessage({ id: 'answer', content: { text: 'Here is what changed.' } }),
    ], true)
    expect([...skills]).toEqual([['answer', ['monitor-changes']]])
  })

  it('lists each skill once, and none for an install that failed', () => {
    const skills = collectTurnInstalledSkills([
      createUserMessage({ content: { text: 'Do both jobs' } }),
      createAssistantMessage({ toolCalls: [install('tc-1', 'clean-import'), install('tc-2', 'clean-import'), install('tc-3', 'triage-support-case', true)] }),
      createAssistantMessage({ id: 'answer', toolCalls: [install('tc-4', 'monitor-changes')] }),
    ], true)
    expect(skills.get('answer')).toEqual(['clean-import', 'monitor-changes'])
  })

  it('keeps each turn\'s installs with that turn, and waits for the running turn to end', () => {
    const transcript = [
      createUserMessage({ content: { text: 'Clean the contacts' } }),
      createAssistantMessage({ id: 'first', toolCalls: [install('tc-1', 'clean-import')] }),
      createUserMessage({ content: { text: 'Now compare the exports' } }),
      createAssistantMessage({ id: 'second', toolCalls: [install('tc-2', 'monitor-changes')] }),
    ]
    expect([...collectTurnInstalledSkills(transcript, false)]).toEqual([['first', ['clean-import']]])
    expect([...collectTurnInstalledSkills(transcript, true)]).toEqual([['first', ['clean-import']], ['second', ['monitor-changes']]])
  })

  it('adds no line to a turn the host\'s note started: its marker and the agent\'s sentence already say it', () => {
    const skills = collectTurnInstalledSkills([
      createUserMessage({ content: { text: 'Compare the two exports' } }),
      createAssistantMessage({ id: 'answer', content: { text: 'Here is what changed.' } }),
      createUserMessage({ content: { text: buildSkillSuggestionNoteForFinishedJob(skill) } }),
      createAssistantMessage({ id: 'told', toolCalls: [install('tc-1', 'monitor-changes')] }),
    ], true)
    expect(skills.size).toBe(0)
  })
})

describe('InstalledSkills', () => {
  it('names the skill, or skills, the agent installed', () => {
    const { rerender } = render(<InstalledSkills names={['monitor-changes']} />)
    expect(screen.getByTestId('installed-skills')).toHaveTextContent('Installed a skill from the library for this kind of job: monitor-changes')
    rerender(<InstalledSkills names={['clean-import', 'monitor-changes']} />)
    expect(screen.getByTestId('installed-skills')).toHaveTextContent('Installed skills from the library for this kind of job: clean-import, monitor-changes')
  })
})
