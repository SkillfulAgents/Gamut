import { Button } from '@renderer/components/ui/button'
import { appendToSessionDraft, sessionDraftKey, useDraftsStore } from '@renderer/context/drafts-context'
import { focusSessionComposer } from './composer-focus'

const YES_NO = [{ label: '👍 Yes', value: 'yes' }, { label: '👎 No', value: 'no' }]
const PILL = 'h-auto min-h-6 max-w-full whitespace-normal [overflow-wrap:anywhere] rounded-full px-2.5 py-0.5 text-left font-normal shadow-none'

/**
 * The draft line an answer adds: `question -> answer`. `[` is escaped the way
 * the composer escapes typed text, so agent-written text cannot spell a chip.
 */
function askAnswerLine(question: string, answer: string): string {
  return `${question} -> ${answer}`.replaceAll('[', '\\[')
}

/**
 * The answers to a question the agent asked, as a row under the block that
 * asks it. An answer never sends: it adds `question -> answer` to the
 * composer, where the person can edit it, add more, and send. Reply adds
 * `question -> ` and moves to the composer to finish in words.
 */
export function AskItem({ question, choices, sessionId, labeled }: { question: string; choices: string[]; sessionId: string; labeled: boolean }) {
  const drafts = useDraftsStore()
  const answer = (value: string) => {
    appendToSessionDraft(drafts, sessionId, askAnswerLine(question, value), { prepend: false })
    if (value) return
    // The append trims its text, so Reply puts back the space the person types after.
    const key = sessionDraftKey(sessionId)
    drafts.update(key, { text: `${drafts.get(key)?.text ?? ''} ` })
    queueMicrotask(() => focusSessionComposer(sessionId))
  }
  const options = choices.length ? choices.map((choice) => ({ label: choice, value: choice })) : YES_NO
  const buttons = (
    <>
      {options.map(({ label, value }) => (
        <Button key={value} type="button" variant="outline" size="xs" className={PILL} aria-label={`Answer ${question}: ${value}`} onClick={() => answer(value)}>
          {label}
        </Button>
      ))}
      <Button type="button" variant="outline" size="xs" className={`${PILL} border-dashed text-muted-foreground`} aria-label={`Reply to ${question}`} onClick={() => answer('')}>
        💬 Reply
      </Button>
    </>
  )
  // A labeled row is two cells of the grid rehypeAsks wraps its block's rows in.
  return labeled ? (
    <span data-testid="ask-item" className="contents">
      <span className="min-w-0 pt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{question}</span>
      <span className="flex flex-wrap gap-1.5">{buttons}</span>
    </span>
  ) : (
    <span data-testid="ask-item" className="mt-1.5 mb-1 flex flex-wrap gap-1.5">{buttons}</span>
  )
}
