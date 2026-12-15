import type { StoppedRequest } from '@shared/lib/types/agent'
import { isSystemMessageText } from './system-message'

/**
 * The note that tells the agent which of its requests to the person a Stop
 * closed unanswered. A Stop starts no turn, so the note rides in front of the
 * person's next message, and is lifted off again before anything shows the
 * message, as the dictation and computer-use notes are: the person never sees
 * it. Not a `[SYSTEM]` line: the transcript hides a message that opens with
 * one, and the host reads it as a notice, not as something a person said.
 * Typed text cannot forge it: the composer escapes a typed `[`.
 */
const MARKER = '[Stopped: You were stopped. The user closed these requests:'
// Only the host's own sentence is lifted: a chat or API sender is not escaped like the composer.
const LEADING_NOTE = /^\[Stopped: You were stopped\. The user closed these requests: [^\n]*\](?:\n\n|$)/

/** A slash command or a system notice only keeps its meaning at the very start of the text. */
export function canCarryStopNote(message: string): boolean {
  return !message.startsWith('/') && !isSystemMessageText(message)
}

export function prependStopNote(message: string, stopped: readonly StoppedRequest[]): string {
  // A line break in a label would end the note early.
  const closed = stopped.map((request) => `your ${request.label} (call ${request.id})`.replace(/[\r\n]+/g, ' ')).join(', ')
  const note = `${MARKER} ${closed}. Ask again if you still need them.]`
  return message ? `${note}\n\n${message}` : note
}

/** Lift the stop note off the front of message text. */
export function parseStopNote(text: string): { cleanText: string; stopped: boolean } {
  const match = LEADING_NOTE.exec(text)
  if (!match) return { cleanText: text, stopped: false }
  return { cleanText: text.slice(match[0].length), stopped: true }
}
