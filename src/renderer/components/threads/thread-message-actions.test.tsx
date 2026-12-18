// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiMessage } from '@shared/lib/types/api'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import type { ThreadContextValue } from '@renderer/context/thread-context'
import { ThreadMessageActions } from './thread-message-actions'

let mockThreads: ThreadContextValue | null = null
vi.mock('@renderer/context/thread-context', () => ({ useThreads: () => mockThreads }))

const message: ApiMessage = { id: 'anchor-1', type: 'assistant', content: { text: 'The invoice was sent.' }, toolCalls: [], createdAt: new Date() }
const thread = (id: string, hasUnread = false): SessionThread => ({
  id, anchorMessageUuid: 'anchor-1', name: null, createdAt: '2026-12-17T10:00:00.000Z', lastActivityAt: '2026-12-17T10:05:00.000Z',
  isActive: false, isAwaitingInput: false, hasUnread,
})
function threadsWith(onMessage: SessionThread[], canReply = true): ThreadContextValue {
  return {
    threadsByAnchor: new Map(onMessage.length ? [['anchor-1', onMessage]] : []),
    canReply,
    openThread: vi.fn(),
    openThreadList: vi.fn(),
    startThread: vi.fn(),
  }
}

describe('ThreadMessageActions', () => {
  beforeEach(() => { mockThreads = null })

  it('renders nothing without a thread context (inside a thread, a read-only mirror)', () => {
    const { container } = render(<ThreadMessageActions message={message} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('offers Reply on a message with no threads, and starts one on it', async () => {
    mockThreads = threadsWith([])
    render(<ThreadMessageActions message={message} />)
    expect(screen.queryByTestId('thread-summary')).toBeNull()
    await userEvent.click(screen.getByTestId('reply-in-thread'))
    expect(mockThreads.startThread).toHaveBeenCalledWith(message)
  })

  it('opens a message\'s only thread directly, with no unread dot when it is read', async () => {
    mockThreads = threadsWith([thread('child-1')])
    render(<ThreadMessageActions message={message} />)
    expect(screen.getByTestId('thread-summary')).toHaveTextContent('1 thread')
    expect(screen.queryByTestId('thread-unread')).toBeNull()
    await userEvent.click(screen.getByTestId('thread-summary'))
    expect(mockThreads.openThread).toHaveBeenCalledWith('child-1')
  })

  it('counts several threads, dots the badge when any is unread, and opens the list on that message', async () => {
    mockThreads = threadsWith([thread('child-1'), thread('child-2', true)])
    render(<ThreadMessageActions message={message} />)
    expect(screen.getByTestId('thread-summary')).toHaveTextContent('2 threads')
    expect(screen.getByTestId('thread-unread')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('thread-summary'))
    expect(mockThreads.openThreadList).toHaveBeenCalledWith('anchor-1')
    expect(mockThreads.openThread).not.toHaveBeenCalled()
  })

  it('shows a viewer the threads but no Reply, and nothing where there are none', () => {
    mockThreads = threadsWith([thread('child-1')], false)
    const { container, rerender } = render(<ThreadMessageActions message={message} />)
    expect(screen.getByTestId('thread-summary')).toBeInTheDocument()
    expect(screen.queryByTestId('reply-in-thread')).toBeNull()
    mockThreads = threadsWith([], false)
    rerender(<ThreadMessageActions message={message} />)
    expect(container).toBeEmptyDOMElement()
  })
})
