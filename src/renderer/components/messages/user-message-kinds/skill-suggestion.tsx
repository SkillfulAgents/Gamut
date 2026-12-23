import { Sparkles } from 'lucide-react'
import { parseFinishedJobSkillName } from '@shared/lib/auto-skill/skill-suggestion-note'
import type { UserMessageKindSpec, UserMessageRenderProps } from './types'

/**
 * Where the host told an agent that had finished a job about a library skill
 * for it. The agent's sentence about installing it follows. Drawn, not hidden:
 * the note starts a turn, and a hidden message that starts one would fold the
 * answer before it into that turn's work.
 */
export function SkillSuggestionMarker({ text, message }: UserMessageRenderProps) {
  const name = parseFinishedJobSkillName(text)
  if (!name) return null
  return (
    <div className="my-6 flex items-center gap-2 text-xs text-muted-foreground" data-testid="skill-suggestion-marker" data-turn-anchor-id={message.id}>
      <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">Found a skill in the library for this kind of job: {name}</span>
    </div>
  )
}

export const skillSuggestionMarker: UserMessageKindSpec = {
  kind: 'skill-suggestion',
  match: (text) => parseFinishedJobSkillName(text) !== null,
  hidden: false,
  Render: SkillSuggestionMarker,
  chrome: 'row',
}
