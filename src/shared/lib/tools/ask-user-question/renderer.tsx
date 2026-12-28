import { defineToolRenderer } from '../renderer-types'
import { CircleHelp } from 'lucide-react'
import type { ToolRendererProps } from '../renderer-types'
import { askUserQuestionDef, type AskUserQuestionInput } from './definition'
import { InlineMarkdown } from '../requests/inline-markdown'
import type { Question, UnansweredReason } from '../types'

const UNANSWERED_LABELS: Record<UnansweredReason, string> = {
  skipped: 'Skipped',
  replied_in_chat: 'Replied in chat',
  dismissed: 'Dismissed',
}

// Use the shared parser, which coerces a JSON-string `questions` argument back
// into an array (some models stringify complex tool args). Casting the raw
// input here instead would let a string reach `questions.map(...)` and crash.
function parseInput(input: unknown): AskUserQuestionInput {
  return askUserQuestionDef.parseInput(input)
}

/**
 * Parse the result string which looks like:
 * 'User has answered your questions: "Which demo?"="Schedule a task"'
 */
function parseAnswers(result: string): Record<string, string> {
  const answers: Record<string, string> = {}
  const pairRegex = /"([^"]+)"="([^"]+)"/g
  let match
  while ((match = pairRegex.exec(result)) !== null) {
    answers[match[1]] = match[2]
  }
  return answers
}

function ExpandedView({ input, result, isError, unansweredQuestions, unansweredNotes }: ToolRendererProps) {
  return (
    <QuestionAnswers
      questions={parseInput(input).questions}
      answers={result && !isError ? parseAnswers(result) : {}}
      unansweredQuestions={unansweredQuestions}
      unansweredNotes={unansweredNotes}
      error={isError ? result ?? undefined : undefined}
    />
  )
}

/**
 * The options an answer names: one, or the labels a multi-select's card joined
 * with commas (a label can hold one itself). None for text the person typed.
 */
function chosenLabels(question: Question, answer: string): string[] {
  const labels = (question.options ?? []).map((option) => option.label)
  if (labels.includes(answer)) return [answer]
  if (!question.multiSelect) return []
  const chosen: string[] = []
  const longestFirst = [...labels].sort((a, b) => b.length - a.length)
  for (let rest = answer; ;) {
    const label = longestFirst.find((candidate) => !chosen.includes(candidate) && (rest === candidate || rest.startsWith(`${candidate}, `)))
    if (label === undefined) return []
    chosen.push(label)
    if (rest === label) return chosen
    rest = rest.slice(label.length + 2)
  }
}

/** A question's options, the chosen ones ticked, and an answer the person typed as a ticked row of its own. */
function QuestionOptions({ question, answer }: { question: Question; answer: string | undefined }) {
  const options = question.options ?? []
  const chosen = answer ? chosenLabels(question, answer) : []
  const typed = chosen.length === 0 ? answer : undefined
  if (options.length === 0 && !typed) return null
  const rowClass = (selected: boolean) => `text-xs flex items-start gap-1 ${selected ? 'font-medium text-foreground' : 'text-muted-foreground'}`
  return (
    <div className="ml-2 space-y-0.5">
      {options.map((opt, j) => {
        const isSelected = chosen.includes(opt.label)
        return (
          <div key={j} className={rowClass(isSelected)}>
            <span className="shrink-0">{isSelected ? '✓' : '○'}</span>
            <span>
              <InlineMarkdown>{opt.label}</InlineMarkdown>
              {opt.description && (
                <span className="text-muted-foreground font-normal ml-1">- <InlineMarkdown>{opt.description}</InlineMarkdown></span>
              )}
            </span>
          </div>
        )
      })}
      {/* What the person typed is shown as typed; the options are agent text, drawn as Markdown. */}
      {typed && (
        <div className={rowClass(true)} data-testid="ask-user-question-typed">
          <span className="shrink-0">✓</span>
          <span className="whitespace-pre-wrap break-words">{typed}</span>
        </div>
      )}
    </div>
  )
}

/** Each question with its options, what the person chose or typed ticked. */
export function QuestionAnswers({ questions, answers, unansweredQuestions, unansweredNotes, error }: {
  questions: AskUserQuestionInput['questions']
  answers: Record<string, string>
  unansweredQuestions?: ToolRendererProps['unansweredQuestions']
  unansweredNotes?: ToolRendererProps['unansweredNotes']
  error?: string
}) {
  const reasonFor = (question: string) => unansweredNotes?.[question] ?? answers[question]

  return (
    <div className="space-y-3">
      {questions && questions.map((q, i) => (
        <div key={i} className="space-y-1">
          {/* Question header chip */}
          {q.header && (
            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200">
              {q.header}
            </span>
          )}

          {/* Question text */}
          <div className="text-xs font-medium"><InlineMarkdown>{q.question}</InlineMarkdown></div>

          {/* How the question went unanswered. Its note (or answer text, from
              older CLIs) is the reason the agent read, so it is shown as that,
              never as an answer. */}
          {unansweredQuestions?.[q.question] ? (
            <div
              className="bg-background text-muted-foreground rounded-item px-2 py-1 text-xs"
              data-testid="ask-user-question-unanswered"
            >
              <span className="font-medium">{UNANSWERED_LABELS[unansweredQuestions[q.question]]}</span>
              {reasonFor(q.question) && <span> · {reasonFor(q.question)}</span>}
            </div>
          ) : null}

          <QuestionOptions question={q} answer={unansweredQuestions?.[q.question] ? undefined : answers[q.question]} />
        </div>
      ))}

      {/* Error case */}
      {error && (
        <div className="bg-background text-red-800 dark:text-red-200 rounded-item p-2 text-xs">
          {error}
        </div>
      )}
    </div>
  )
}

export const askUserQuestionRenderer = defineToolRenderer(askUserQuestionDef, {
  icon: CircleHelp,
  ExpandedView,
})
