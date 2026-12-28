// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { buildSkillSuggestionNote, buildSkillSuggestionNoteForFinishedJob } from '@shared/lib/auto-skill/skill-suggestion-note'
import { createUserMessage } from '@renderer/test/factories'
import { classifyUserText } from './index'
import { SkillSuggestionMarker } from './skill-suggestion'

const skill = { name: 'monitor-changes', description: 'Compare two exports.', skillsetId: 'community', path: 'skills/monitor-changes/SKILL.md' }

it('marks where an agent that had finished was told of a skill, with its name and none of the note', () => {
  const renderMarkdown = vi.fn()
  render(<SkillSuggestionMarker text={buildSkillSuggestionNoteForFinishedJob(skill)} message={createUserMessage()} renderMarkdown={renderMarkdown} />)
  const marker = screen.getByTestId('skill-suggestion-marker')
  expect(marker).toHaveTextContent('Found a skill in the library for this kind of job: monitor-changes')
  expect(marker).not.toHaveTextContent('[SYSTEM]')
  expect(marker).not.toHaveTextContent('install_team_skill')
  expect(renderMarkdown).not.toHaveBeenCalled()
})

it('is drawn for the note that starts a turn, while the one that joins a running turn stays hidden', () => {
  // Shown, it keeps the answer before it out of the work of the turn it starts.
  expect(classifyUserText(buildSkillSuggestionNoteForFinishedJob(skill))).toMatchObject({ kind: 'skill-suggestion', hidden: false, chrome: 'row' })
  expect(classifyUserText(buildSkillSuggestionNote(skill))).toMatchObject({ kind: 'system', hidden: true })
})

it('draws nothing for other text', () => {
  render(<SkillSuggestionMarker text="[SYSTEM] Other message" message={createUserMessage()} renderMarkdown={vi.fn()} />)
  expect(screen.queryByTestId('skill-suggestion-marker')).not.toBeInTheDocument()
})
