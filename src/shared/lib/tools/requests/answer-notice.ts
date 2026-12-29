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
  'Not answered yet. The request is shown to the user as a card. If they answer, it arrives later as a message. ' +
  'Do not assume an answer: continue work that does not depend on it, or end your turn.'

/** The value a detached call is released with; the container returns its note as the call's result (`pendingNote`). */
export const WAITING_VALUE = { pending: WAITING_NOTE }

/** The CLI's whole result for a question with no answers: the container adds the note beside it (claude-code.ts). */
const NO_ANSWERS_RESULT = 'The user did not answer the questions.'

/** True when a tool's result says the person has not answered yet. A question they skipped reads the same, but is marked `skipped`. */
export function isWaitingResult(result: string | null | undefined, { skipped = false } = {}): boolean {
  return result === WAITING_NOTE || (result === NO_ANSWERS_RESULT && !skipped)
}

/** How a person settled a request; `text` overrides the answer's text read from the value. */
export type PersonAnswer =
  | { outcome: 'answered'; value: unknown; text?: string }
  | { outcome: 'declined'; reason?: string; unanswered?: 'skipped' }

function questionsOf(request: PendingUserInputRequest): string[] {
  if (request.kind !== 'question') return []
  // Models emit malformed questions (definition.ts): keep only entries that have one.
  return (askUserQuestionDef.parseInput(request.payload).questions ?? []).flatMap((q: unknown) =>
    typeof q === 'object' && q !== null && 'question' in q && typeof q.question === 'string' ? [q.question] : [])
}

/** What the request asked, as its answer restates it: one line, whatever the agent wrote. */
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
    case 'script_run': return `request to run a script (${JSON.stringify(request.payload.explanation ?? '')})`
    default: return `${request.kind.replace(/_/g, ' ')} request`
  }
}

/** What the person sees of what was asked: `asked` without its request wording. */
export function askedForPerson(asked: string): string {
  return asked.replace(/^(questions? |request (for|to) (the )?)/, '')
}

const OUTCOMES = ['answered', 'declined', 'skipped'] as const
/** What the transcript shows of an answer. */
export interface AnswerView {
  outcome: (typeof OUTCOMES)[number]
  asked: string
  reason?: string
  questions?: z.infer<typeof questionAnswersSchema>['questions']
  answers?: z.infer<typeof questionAnswersSchema>['answers']
}

/** A question's card as it was answered, for the transcript: its message's last line (as deliver_file's `Delivered:` line). */
const questionAnswersSchema = z.object({ questions: z.array(requestQuestionSchema), answers: z.record(z.string(), z.string()) })
const VIEW_LINE = '\n\nAnswer: '
const REASON = ' Their reason:\n'

/** The message a person's answer reaches the agent as. A secret's value is never in it. */
export function answerNotice(request: PendingUserInputRequest, answer: PersonAnswer): string {
  const skipped = answer.outcome === 'declined' && answer.unanswered === 'skipped'
  const header = `${SYSTEM_MESSAGE_PREFIX}The user ${skipped ? 'skipped' : answer.outcome} your ${asked(request)} (call ${request.id}).`
  if (answer.outcome === 'answered') return `${header}\n${answer.text ?? answeredText(request, answer.value)}${questionView(request, answer.value)}`
  const reason = answer.reason ? `${REASON}${quoteLines(answer.reason)}` : ''
  return `${header}${reason}\n${skipped ? 'A skip is not a yes.' : 'You may need to proceed without it or ask the user for an alternative approach.'}`
}

/**
 * The message a request closed unanswered reaches the agent as: by a Stop, or by a message the
 * person wrote in chat instead. The chat shows nothing of it.
 */
export function closedNotice(request: PendingUserInputRequest, repliedInChat = false): string {
  return `${SYSTEM_MESSAGE_PREFIX}The user ${repliedInChat
    ? `wrote a message instead of answering your ${asked(request)} (call ${request.id}) on its card, which is now closed. Read their message: it may be the answer, or about something else.`
    : `closed your ${asked(request)} (call ${request.id}) without answering.`} Ask again if you still need it.`
}

function answeredText(request: PendingUserInputRequest, value: unknown): string {
  if (request.kind === 'secret') return `The secret ${request.payload.secretName} is saved.`
  if (request.kind !== 'question' || typeof value !== 'object' || value === null) return quoteLines(String(value))
  const answers = new Map(Object.entries(value))
  return questionsOf(request).map((q) => `${JSON.stringify(q)}:\n${quoteLines(String(answers.get(q) ?? ''))}`).join('\n')
}

function questionView(request: PendingUserInputRequest, value: unknown): string {
  if (request.kind !== 'question' || !Array.isArray(request.payload.questions) || typeof value !== 'object' || value === null) return ''
  const questions = request.payload.questions.flatMap((q: unknown) => requestQuestionSchema.safeParse(q).data ?? [])
  const answers = Object.fromEntries(Object.entries(value).map(([q, a]) => [q, String(a)]))
  return `${VIEW_LINE}${JSON.stringify({ questions, answers } satisfies z.infer<typeof questionAnswersSchema>)}`
}

const HEADER = new RegExp(`^The user (${OUTCOMES.join('|')}) your (.+) \\(call [^()\\s]+\\)\\.( Their reason:)?$`)

/** Read back what `answerNotice` says of an answer; null for any other text. */
export function parseAnswerNotice(message: string): AnswerView | null {
  if (!message.startsWith(SYSTEM_MESSAGE_PREFIX)) return null
  const [header, ...body] = message.slice(SYSTEM_MESSAGE_PREFIX.length).split('\n')
  const match = HEADER.exec(header)
  const outcome = OUTCOMES.find((known) => known === match?.[1])
  if (!match || !outcome) return null
  const view: AnswerView = { outcome, asked: match[2] }
  if (match[3]) {
    const end = body.findIndex((line) => !line.startsWith('> '))
    return { ...view, reason: body.slice(0, end < 0 ? undefined : end).map((line) => line.slice(2)).join('\n') }
  }
  const at = message.lastIndexOf(VIEW_LINE)
  if (outcome !== 'answered' || !view.asked.startsWith('question') || at < 0) return view
  try {
    return { ...view, ...questionAnswersSchema.safeParse(JSON.parse(message.slice(at + VIEW_LINE.length))).data }
  } catch {
    return view
  }
}
