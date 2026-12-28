import { Sparkles } from 'lucide-react'
import { parseFinishedJobSkillName } from '@shared/lib/auto-skill/skill-suggestion-note'
import { parseToolResult } from '@renderer/lib/parse-tool-result'
import type { ApiMessageOrBoundary, ApiToolCall } from '@shared/lib/types/api'
import { isTurnStartingUserMessage } from './pending-message'

/** The name of the skill a tool call installed from the library, or null for any other call and for an install that failed. */
function installedBy(tc: ApiToolCall): string | null {
  if (tc.name !== 'mcp__user-input__install_team_skill' || tc.isError) return null
  return /^Installed "([^"]+)"/.exec(parseToolResult(tc.result).text ?? '')?.[1] ?? null
}

/**
 * The skills an agent installed from the library in each turn, keyed by the
 * turn's last assistant message id, to say so under its answer: the install
 * itself is folded into the turn's work. A turn the host's note started
 * (`user-message-kinds/skill-suggestion.tsx`) already says it above the
 * agent's own sentence, so it gets no second line.
 */
export function collectTurnInstalledSkills(messages: ApiMessageOrBoundary[], lastTurnComplete: boolean): Map<string, string[]> {
  const byTurn = new Map<string, string[]>()
  let names: string[] = []
  let lastAssistantMessageId: string | null = null
  let saidAbove = false
  const closeTurn = () => {
    if (lastAssistantMessageId && names.length > 0 && !saidAbove) byTurn.set(lastAssistantMessageId, names)
  }
  for (const msg of messages) {
    if (isTurnStartingUserMessage(msg)) {
      closeTurn()
      names = []
      lastAssistantMessageId = null
      saidAbove = msg.type === 'user' && parseFinishedJobSkillName(msg.content.text) !== null
    } else if (msg.type === 'assistant') {
      lastAssistantMessageId = msg.id
      for (const tc of msg.toolCalls) {
        const name = installedBy(tc)
        if (name && !names.includes(name)) names.push(name)
      }
    }
  }
  if (lastTurnComplete) closeTurn()
  return byTurn
}

/** Under an answer: the skills the agent installed from the library while it worked on it. */
export function InstalledSkills({ names }: { names: string[] }) {
  return (
    <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground" data-testid="installed-skills">
      <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        Installed {names.length === 1 ? 'a skill' : 'skills'} from the library for this kind of job: {names.join(', ')}
      </span>
    </div>
  )
}
