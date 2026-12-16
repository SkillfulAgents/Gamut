import { z } from 'zod'
import { askUserQuestionDef } from '../ask-user-question/definition'
import { getProviderDisplayName } from '@shared/lib/account-providers/service-catalog'
import { SYSTEM_MESSAGE_PREFIX, quoteLines } from '@shared/lib/utils/system-message'
import type { PendingUserInputRequest } from './request-schema'
import { requestQuestionSchema } from './request-text'

/** What the person sees on a call that returned the waiting note. */
export const WAITING_LABEL = 'Sent to you.'

/** What a detached request's call returns at once. */
export const WAITING_NOTE =
  'Not answered yet. The request is shown to the user as a card. If they answer, it arrives as a message. ' +
  'Continue work that does not depend on it, or end your turn.'

/** How a person settled a request; `text` overrides the answer's text read from the value. */
export type PersonAnswer =
  | { outcome: 'answered'; value: unknown; text?: string }
  | { outcome: 'declined'; reason: string; unanswered?: 'skipped' }

function questionsOf(request: PendingUserInputRequest): string[] {
  if (request.kind !== 'question') return []
  // Models emit malformed questions (definition.ts): keep only entries that have one.
  return (askUserQuestionDef.parseInput(request.payload).questions ?? []).flatMap((q: unknown) =>
    typeof q === 'object' && q !== null && 'question' in q && typeof q.question === 'string' ? [q.question] : [])
}

/** The value a detached call is released with: the note in each question's slot, else as `pending`. */
export function waitingValue(request: PendingUserInputRequest): Record<string, string> {
  return request.kind === 'question'
    ? Object.fromEntries(questionsOf(request).map((question) => [question, WAITING_NOTE]))
    : { pending: WAITING_NOTE }
}

/** What the request asked, as its answer restates it. */
export function asked(request: PendingUserInputRequest): string {
  switch (request.kind) {
    case 'question': {
      const questions = questionsOf(request)
      return `${questions.length === 1 ? 'question' : 'questions'} ${questions.map((q) => JSON.stringify(q)).join(', ')}`
    }
    case 'secret': return `request for the secret ${request.payload.secretName}`
    case 'connected_account': return `request for ${request.payload.toolkit ? getProviderDisplayName(request.payload.toolkit) : 'account'} access`
    case 'file': return `request for a file (${JSON.stringify(request.payload.description ?? '')})`
    case 'remote_mcp': return `request for the remote MCP server ${request.payload.url}`
    case 'integration_setup': return `request to set up ${request.payload.provider}`
    default: return `${request.kind.replace(/_/g, ' ')} request`
  }
}

/** What the person sees of what was asked: `asked` without its request wording. */
export function askedForPerson(asked: string): string {
  return asked.replace(/^request (for|to) (the )?/, '')
}

/** What the transcript shows of an answer, carried on its message's last line (as deliver_file's `Delivered:` line). */
const answerViewSchema = z.object({
  outcome: z.enum(['answered', 'declined']),
  asked: z.string(),
  reason: z.string().optional(),
  questions: z.array(requestQuestionSchema).optional(),
  answers: z.record(z.string(), z.string()).optional(),
})
export type AnswerView = z.infer<typeof answerViewSchema>
const VIEW_LINE = '\n\nAnswer: '

function viewOf(request: PendingUserInputRequest, answer: PersonAnswer): AnswerView {
  const view = { outcome: answer.outcome, asked: asked(request) }
  if (answer.outcome === 'declined') return { ...view, reason: answer.reason }
  if (request.kind !== 'question' || !Array.isArray(request.payload.questions) || typeof answer.value !== 'object' || answer.value === null) return view
  const questions = request.payload.questions.flatMap((q: unknown) => requestQuestionSchema.safeParse(q).data ?? [])
  return { ...view, questions, answers: Object.fromEntries(Object.entries(answer.value).map(([q, a]) => [q, String(a)])) }
}

/** The message a person's answer reaches the agent as. A secret's value is never in it. */
export function answerNotice(request: PendingUserInputRequest, answer: PersonAnswer): string {
  const header = `${SYSTEM_MESSAGE_PREFIX}The user ${answer.outcome} your ${asked(request)} (call ${request.id}).`
  const body = answer.outcome === 'answered'
    ? `${header}\n${answer.text ?? answeredText(request, answer.value)}`
    : `${header} Their reason:\n${quoteLines(answer.reason)}\nYou may need to proceed without it or ask the user for an alternative approach.`
  return `${body}${VIEW_LINE}${JSON.stringify(viewOf(request, answer))}`
}

/** The message a Stop that closed the request unanswered reaches the agent as. No view line: the chat shows nothing of it. */
export function closedNotice(request: PendingUserInputRequest): string {
  return `${SYSTEM_MESSAGE_PREFIX}The user closed your ${asked(request)} (call ${request.id}) without answering. Ask again if you still need it.`
}

function answeredText(request: PendingUserInputRequest, value: unknown): string {
  if (request.kind === 'secret') return `The secret ${request.payload.secretName} is saved.`
  if (request.kind !== 'question' || typeof value !== 'object' || value === null) return quoteLines(String(value))
  const answers = new Map(Object.entries(value))
  return questionsOf(request).map((q) => `${JSON.stringify(q)}:\n${quoteLines(String(answers.get(q) ?? ''))}`).join('\n')
}

/** True when a tool's result is the waiting note: the call's own text, or each of a question's answers. */
export function isWaitingResult(result: string | null | undefined): boolean {
  if (result === WAITING_NOTE) return true
  const answers = [...(result ?? '').matchAll(/"[^"]+"="([^"]+)"/g)]
  return answers.length > 0 && answers.every((match) => match[1] === WAITING_NOTE)
}

/** Read back the view `answerNotice` put on its message; null for any other text. */
export function parseAnswerNotice(message: string): AnswerView | null {
  const at = message.lastIndexOf(VIEW_LINE)
  if (!message.startsWith(SYSTEM_MESSAGE_PREFIX) || at < 0) return null
  try {
    return answerViewSchema.safeParse(JSON.parse(message.slice(at + VIEW_LINE.length))).data ?? null
  } catch {
    return null
  }
}
