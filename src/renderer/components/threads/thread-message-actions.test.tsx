// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ThreadMessageActions } from './thread-message-actions'

vi.mock('@renderer/context/thread-context', () => ({
  useOptionalThread: () => ({ sessionId: 'main', canReply: true, byAnchor: new Map() }),
}))
afterEach(cleanup)

it.each(['user', 'assistant'] as const)('only offers Reply on a local %s message after a fork', type => {
  const message = { id: 'source', type, content: { text: 'Question' }, createdAt: new Date(), toolCalls: [] }
  const { rerender } = render(<ThreadMessageActions message={{ ...message, forked: true }} sessionId="main" />)
  expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  rerender(<ThreadMessageActions message={message} sessionId="main" />)
  expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy()
})
