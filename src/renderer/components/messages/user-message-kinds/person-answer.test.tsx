// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { answerNotice } from '@shared/lib/tools/requests/answer-notice'
import { pendingUserInputRequestSchema } from '@shared/lib/tools/requests/request-schema'
import { createUserMessage } from '@renderer/test/factories'
import { classifyUserText } from '.'
import { PersonAnswerNotice } from './person-answer'

const question = pendingUserInputRequestSchema.parse({
  id: 'call-q', kind: 'question', scope: { sessionId: 's-1' }, blocking: true, payload: { questions: [{ question: 'Which DB?' }] },
})

it('shows a person\'s answer as its own message: the question block with the whole answer, quotes included, not the raw [SYSTEM] text', () => {
  const text = answerNotice(question, { outcome: 'answered', value: { 'Which DB?': 'Postgres, the "fast" one' } })
  expect(classifyUserText(text).kind).toBe('person-answer')
  render(<PersonAnswerNotice text={text} message={createUserMessage()} renderMarkdown={vi.fn()} />)

  const notice = screen.getByTestId('person-answer-notice')
  expect(within(notice).getByText('Which DB?')).toBeInTheDocument()
  expect(within(notice).getByText('Postgres, the "fast" one')).toBeInTheDocument()
  expect(notice).not.toHaveTextContent('[SYSTEM]')
})

it('shows a skipped question with the reason the person typed', () => {
  render(<PersonAnswerNotice text={answerNotice(question, { outcome: 'declined', reason: 'Ask Sam', unanswered: 'skipped' })} message={createUserMessage()} renderMarkdown={vi.fn()} />)

  const notice = screen.getByTestId('person-answer-notice')
  expect(within(notice).getByText('Skipped · "Which DB?"')).toBeInTheDocument()
  expect(within(notice).getByText('Ask Sam')).toBeInTheDocument()
})
