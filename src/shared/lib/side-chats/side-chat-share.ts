import { joinNames } from '@shared/lib/session-threads/thread-share'

/**
 * "Reply in main": what a side chat said, put in the session's composer for
 * the person to edit and send. The main agent never saw the side chat, so the
 * draft carries it, opened with the answer it came from, the way "Send
 * thread to agent" carries a thread.
 */

export interface SideChatTurn {
  /** A person's name, or null for the agent's own reply in the side chat. */
  name: string | null
  text: string
}

const ANSWER_EXCERPT_MAX = 120

export function formatSideChatForMain(answer: string | undefined, turns: readonly SideChatTurn[]): string {
  const people = [...new Set(turns.flatMap((turn) => turn.name ? [turn.name] : []))]
  const who = people.length === 0 ? 'Someone' : joinNames(people)
  const plainAnswer = answer?.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '')
  const on = plainAnswer
    ? ` on your answer “${plainAnswer.length > ANSWER_EXCERPT_MAX ? `${plainAnswer.slice(0, ANSWER_EXCERPT_MAX).trimEnd()}…` : plainAnswer}”`
    : ''
  const lines = [
    `${who} asked about this in a side chat${on}. Here is the side chat:`,
    // Plain paragraphs, not a > quote: the composer keeps Enter inside a quote to continue it.
    ...turns.map((turn) => `${turn.name ? `**${turn.name}:**` : '**You, in the side chat:**'}\n${turn.text.trim()}`),
  ]
  return lines.join('\n\n')
}
