// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadModel } from '@renderer/context/thread-context'
import { ThreadHistory } from './thread-agent-history'

const transcript = vi.hoisted(() => vi.fn())
const interrupt = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({}) }))
vi.mock('@renderer/components/layout/session-chat-column', () => ({ SessionRequestCards: () => null }))
vi.mock('@renderer/components/messages/agent-activity-indicator', () => ({ AgentActivityIndicator: () => null }))
vi.mock('@renderer/components/messages/tool-call-item', () => ({ ToolCallItem: () => null }))
vi.mock('@renderer/context/session-background-tasks-context', () => ({
  SessionBackgroundTasksProvider: ({ children }: { children: ReactNode }) => children,
}))
const stream = vi.hoisted(() => ({
  streamingMessage: null as string | null,
  isActive: false,
  isWaitingBackground: true,
  backgroundTasks: [{ taskId: 'task', startedAt: 1 }],
}))
vi.mock('@renderer/hooks/use-message-stream', () => ({ useMessageStream: () => stream }))
vi.mock('@renderer/hooks/use-messages', () => ({
  useMessages: transcript,
  useInterruptSession: () => ({ mutateAsync: interrupt, mutate: interrupt }),
  useCancelQueuedMessage: () => ({}),
}))
vi.mock('@shared/lib/tools/requests/use-pending-requests', () => ({ usePendingRequests: () => ({ items: [] }) }))
vi.mock('@renderer/hooks/use-session-threads', () => ({ useMarkThreadRead: () => ({ mutateAsync: vi.fn() }) }))
vi.mock('@renderer/hooks/use-notifications', () => ({ useMarkSessionNotificationsRead: () => ({}) }))
vi.mock('./thread-entry', () => ({ ThreadEntry: ({ text }: { text: string }) => <span>{text}</span> }))
vi.mock('@renderer/context/session-tray-context', () => ({
  WithoutSessionTray: ({ children }: { children: ReactNode }) => children,
}))
afterEach(() => {
  cleanup()
  stream.streamingMessage = null
})

it('asks before stopping background work and sends the confirmed scope to the child', () => {
  transcript.mockReturnValue({ data: [] })
  const view = render(<ThreadHistory {...historyProps()} />)
  fireEvent.click(view.getByTestId('stop-button'))
  expect(interrupt).not.toHaveBeenCalled()
  expect(view.queryByTestId('stop-session-keep-tasks')).toBeNull()
  fireEvent.click(view.getByTestId('stop-session-cancel'))
  expect(interrupt).not.toHaveBeenCalled()
  fireEvent.click(view.getByTestId('stop-button'))
  fireEvent.click(view.getByTestId('stop-session-everything'))
  expect(interrupt).toHaveBeenCalledWith({ sessionId: 'child', agentSlug: 'scout', scope: 'all' })
})

function historyProps(): ComponentProps<typeof ThreadHistory> {
  return {
    model: { view: { kind: 'chat' }, agentSlug: 'scout', canReply: true, summaries: new Map() } as ThreadModel,
    discussionId: 'discussion',
    childId: 'child',
    follow: { scrollRef: { current: null }, releaseFollow: vi.fn(), writeScrollTop: vi.fn(), rememberPosition: vi.fn() },
    page: {
      data: [],
      hasPreviousPage: false,
      fetchPreviousPage: vi.fn(),
      isFetchingPreviousPage: false,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    },
    renderReply: (row: { id: string }) => <span key={row.id}>{row.id}</span>,
  }
}

const answer = (time: number) => ({
  id: 'a' + time, type: 'assistant' as const, createdAt: new Date(time), content: { text: 'a' + time }, toolCalls: [],
})
const teammate = (time: number) => ({
  id: 'h' + time, createdAt: new Date(time).toISOString(), text: '', sender: null, discussionId: 'discussion',
})

it('offers just one earlier button, changing sources as the gap moves', () => {
  const props = historyProps()
  props.page.data = [teammate(1), teammate(6)]
  props.page.hasPreviousPage = true
  const fetchOlder = vi.fn()
  transcript.mockReturnValue({ data: [answer(5)], fetchOlder, hasOlder: true })
  const view = render(<ThreadHistory {...props} />)
  const earlier = () => view.getByRole('button', { name: /Load earlier/ })
  expect(view.queryByText('h1')).toBeNull()
  expect(view.container.textContent).toContain('a5h6')
  fireEvent.click(earlier())
  expect(fetchOlder).toHaveBeenCalledOnce()
  expect(props.page.fetchPreviousPage).not.toHaveBeenCalled()
  transcript.mockReturnValue({ data: [answer(0), answer(5)], fetchOlder, hasOlder: true })
  view.rerender(<ThreadHistory {...props} />)
  expect(view.container.textContent).toContain('h1a5h6')
  fireEvent.click(earlier())
  expect(props.page.fetchPreviousPage).toHaveBeenCalledOnce()
})

it('does not walk unrelated history for a missing target but fills the gap once it is loaded', () => {
  const props = historyProps()
  props.page.data = [teammate(6)]
  props.page.hasPreviousPage = true
  props.model.view = { kind: 'chat', id: 'discussion', parent: answer(0), reply: { kind: 'agent', id: 'a5' } }
  const fetchOlder = vi.fn()
  transcript.mockReturnValue({ data: [answer(9)], fetchOlder, hasOlder: true })
  const view = render(<ThreadHistory {...props} />)
  expect(fetchOlder).toHaveBeenCalledOnce()
  expect(props.page.fetchPreviousPage).not.toHaveBeenCalled()
  transcript.mockReturnValue({ data: [answer(5), answer(9)], fetchOlder, hasOlder: false })
  view.rerender(<ThreadHistory {...props} />)
  expect(props.page.fetchPreviousPage).toHaveBeenCalledOnce()
})

it('shows an answer once when a reply lands after it and before the next answer starts', () => {
  // The stream holds an answer's text until the next answer starts, and a
  // reply sent meanwhile is already the transcript's last row by then.
  stream.streamingMessage = 'First answer'
  const saved = { ...answer(1), content: { text: 'First answer' } }
  const reply = { id: 'u2', type: 'user' as const, createdAt: new Date(2), content: { text: 'And then?' }, toolCalls: [] }
  transcript.mockReturnValue({ data: [saved, reply] })
  const view = render(<ThreadHistory {...historyProps()} />)
  expect(view.getAllByText('First answer')).toHaveLength(1)
  stream.streamingMessage = 'Second answer'
  view.rerender(<ThreadHistory {...historyProps()} />)
  expect(view.getByText('Second answer')).toBeTruthy()
})
