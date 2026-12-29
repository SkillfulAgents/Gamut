import { MessageSquareReply } from 'lucide-react'
import { askUserQuestionDef } from '@shared/lib/tools/ask-user-question/definition'
import { QuestionAnswers } from '@shared/lib/tools/ask-user-question/renderer'
import { askedForPerson, parseAnswerNotice, type AnswerView } from '@shared/lib/tools/requests/answer-notice'
import type { UserMessageKindSpec, UserMessageRenderProps } from './types'

const OUTCOME_LABELS: Record<AnswerView['outcome'], string> = { answered: 'Answered', declined: 'Declined', skipped: 'Skipped' }

/** A person's answer to a request the agent stopped waiting on: the question block, answered, or what was asked and any reason. */
export function PersonAnswerNotice({ text, message }: UserMessageRenderProps) {
  const view = parseAnswerNotice(text)
  if (!view) return null
  const questions = view.answers && askUserQuestionDef.parseInput({ questions: view.questions }).questions
  const outcome = OUTCOME_LABELS[view.outcome]
  return (
    <div className="my-6 rounded-card border border-border bg-muted/30 px-4 py-3 text-sm" data-testid="person-answer-notice" data-turn-anchor-id={message.id}>
      <div className="flex items-start gap-3">
        <MessageSquareReply className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 space-y-2">
          <p className="font-medium text-foreground break-words">{questions ? outcome : `${outcome} · ${askedForPerson(view.asked)}`}</p>
          {questions ? (
            <QuestionAnswers questions={questions} answers={view.answers ?? {}} />
          ) : view.reason && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{view.reason}</p>}
        </div>
      </div>
    </div>
  )
}

export const personAnswerNotice: UserMessageKindSpec = {
  kind: 'person-answer',
  match: (text) => parseAnswerNotice(text) !== null,
  hidden: false,
  Render: PersonAnswerNotice,
  chrome: 'row',
}
