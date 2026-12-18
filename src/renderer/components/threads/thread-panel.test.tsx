// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps, ReactNode } from 'react'
import type { ApiMessage } from '@shared/lib/types/api'
import type { MessageInput } from '@renderer/components/messages/message-input'
import type { MessageList } from '@renderer/components/messages/message-list'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import { ThreadPanel, type ThreadTarget } from './thread-panel'

const mocks = vi.hoisted(() => ({
  threads: undefined as SessionThread[] | undefined,
  refetchThreads: vi.fn(),
  canUseAgent: true,
  navigate: vi.fn(),
  markNotificationsRead: vi.fn(async () => {}),
  setMarkedUnread: vi.fn(async () => ({})),
  rename: vi.fn(),
  parentMessages: [] as ApiMessage[],
  composer: undefined as ComponentProps<typeof MessageInput> | undefined,
  list: undefined as ComponentProps<typeof MessageList> | undefined,
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@renderer/hooks/use-session-threads', () => ({
  useSessionThreads: () => ({ data: mocks.threads, isError: false, refetch: mocks.refetchThreads }),
}))
vi.mock('@renderer/hooks/use-sessions', () => ({
  useSession: () => ({ data: undefined }),
  useSetSessionMarkedUnread: () => ({ mutateAsync: mocks.setMarkedUnread }),
  useUpdateSessionName: () => ({ mutate: mocks.rename }),
}))
vi.mock('@renderer/hooks/use-notifications', () => ({
  useMarkSessionNotificationsRead: () => ({ mutateAsync: mocks.markNotificationsRead }),
}))
vi.mock('@renderer/hooks/use-messages', () => ({ useMessages: () => ({ data: mocks.parentMessages }) }))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ user: null, isAuthMode: false, canUseAgent: () => mocks.canUseAgent }),
}))
vi.mock('@shared/lib/tools/requests/use-pending-requests', () => ({ usePendingRequests: () => ({ items: [], count: 0 }) }))
vi.mock('@renderer/context/session-background-tasks-context', () => ({
  SessionBackgroundTasksProvider: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('@renderer/components/provider-error/provider-error-placement', () => ({
  ProviderErrorPlacement: ({ children }: { children: (slot: { displaced: boolean }) => ReactNode }) => children({ displaced: false }),
}))
vi.mock('@renderer/components/messages/agent-activity-indicator', () => ({ AgentActivityIndicator: () => null }))
vi.mock('@renderer/components/messages/ghost-message-item', () => ({
  GhostMessageItem: ({ text }: { text: string }) => <div data-testid="message-user">{text}</div>,
}))
// The real list and composer are the main chat's and are tested there. These stand in to show what the panel hands them.
vi.mock('@renderer/components/messages/message-list', () => ({
  MessageList: (props: ComponentProps<typeof MessageList>) => {
    mocks.list = props
    return (
      <div data-testid="message-list" data-session={props.sessionId}>
        {props.pendingUserMessages?.map((pending) => <div key={pending.localId} data-testid="message-user">{pending.text}</div>)}
      </div>
    )
  },
}))
vi.mock('@renderer/components/messages/message-input', () => ({
  MessageInput: (props: ComponentProps<typeof MessageInput>) => {
    mocks.composer = props
    return <textarea data-testid="message-input" data-session={props.sessionId ?? ''} />
  },
}))

const anchor: ApiMessage = { id: 'anchor-1', type: 'assistant', content: { text: '## Summary\n\nThe **invoice** was sent.' }, toolCalls: [], createdAt: new Date() }
const thread = (overrides: Partial<SessionThread> = {}): SessionThread => ({
  id: 'child-1', anchorMessageUuid: 'anchor-1', name: 'About the invoice', createdAt: '2026-12-17T10:00:00.000Z',
  lastActivityAt: '2026-12-17T10:05:00.000Z', isActive: false, isAwaitingInput: false, hasUnread: false, ...overrides,
})

function renderPanel(target: ThreadTarget | null) {
  const openDetail = vi.fn()
  const panel = (next: ThreadTarget | null) => <ThreadPanel agentSlug="agent-1" sessionId="parent-1" target={next} openDetail={openDetail} />
  const view = render(panel(target))
  return { openDetail, show: (next: ThreadTarget | null) => view.rerender(panel(next)) }
}

describe('ThreadPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.threads = undefined
    mocks.canUseAgent = true
    mocks.parentMessages = []
    mocks.composer = undefined
    mocks.list = undefined
  })

  describe('the list', () => {
    it('names each thread, in the order the server gives, with what is happening in it', async () => {
      mocks.threads = [
        thread({ id: 'child-2', name: '', isActive: true, hasUnread: true }),
        thread({ id: 'child-3', name: 'Needs you', isAwaitingInput: true, isActive: true }),
        thread(),
      ]
      const { openDetail } = renderPanel(null)
      const rows = screen.getAllByTestId('thread-row')
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringMatching(/^New threadWorking… · /),
        expect.stringMatching(/^Needs youInput needed · /),
        expect.stringMatching(/^About the invoice/),
      ])
      expect(within(rows[0]).getByTestId('thread-unread')).toBeInTheDocument()
      expect(within(rows[2]).queryByTestId('thread-unread')).toBeNull()
      await userEvent.click(rows[2])
      expect(openDetail).toHaveBeenCalledWith({ view: 'thread', threadId: 'child-1' })
    })

    it('narrows to one message\'s threads, with the way back to all of them', async () => {
      mocks.threads = [thread(), thread({ id: 'child-2', anchorMessageUuid: 'anchor-2', name: 'Elsewhere' })]
      const { openDetail } = renderPanel({ view: 'list', anchorMessageUuid: 'anchor-1' })
      expect(screen.getAllByTestId('thread-row')).toHaveLength(1)
      expect(screen.getByTestId('thread-row')).toHaveTextContent('About the invoice')
      await userEvent.click(screen.getByRole('button', { name: 'All threads' }))
      expect(openDetail).toHaveBeenCalledWith(null)
    })

    it('says so when there are none', () => {
      mocks.threads = []
      renderPanel(null)
      expect(screen.getByTestId('thread-panel')).toHaveTextContent('No threads yet')
    })
  })

  describe('a new thread', () => {
    const target: ThreadTarget = { view: 'new', key: 'draft-1', anchor }

    it('hands the composer the message to start the thread on, with no session yet', () => {
      renderPanel(target)
      expect(mocks.composer).toMatchObject({ sessionId: null, agentSlug: 'agent-1', thread: { parentSessionId: 'parent-1', anchorMessageUuid: 'anchor-1' } })
      expect(screen.queryByTestId('message-list')).toBeNull()
      expect(screen.getByTestId('thread-source')).toHaveTextContent('Summary The invoice was sent.')
    })

    it('shows the first message at once, then becomes the thread without losing it or the composer', async () => {
      const { openDetail, show } = renderPanel(target)
      const composer = screen.getByTestId('message-input')

      // Sent: nothing has been created, and the message is on screen.
      act(() => mocks.composer!.onMessageSent!('First reply', 'local-1', false))
      expect(screen.getByTestId('pending-user-message')).toHaveTextContent('First reply')
      expect(screen.queryByTestId('message-list')).toBeNull()

      // Created and sent: the tab's target takes the child id under the same key.
      act(() => {
        mocks.composer!.onSessionCreated!('child-1', 'First reply', 'uuid-1')
        mocks.composer!.onMessageUuidAssigned!('local-1', 'uuid-1', false)
      })
      expect(openDetail).toHaveBeenCalledWith({ ...target, threadId: 'child-1' })
      show({ ...target, threadId: 'child-1' })

      expect(screen.getByTestId('message-list')).toHaveAttribute('data-session', 'child-1')
      expect(mocks.list!.pendingUserMessages).toEqual([expect.objectContaining({ localId: 'local-1', uuid: 'uuid-1', text: 'First reply', queued: false })])
      expect(screen.getByTestId('message-user')).toHaveTextContent('First reply')
      // The same composer element, now on the child: not remounted, so its focus and draft survive.
      expect(screen.getByTestId('message-input')).toBe(composer)
      expect(composer).toHaveAttribute('data-session', 'child-1')

      // The transcript shows the message: the pending copy goes.
      act(() => mocks.list!.onPendingMessageAppeared!('local-1'))
      expect(mocks.list!.pendingUserMessages).toEqual([])
    })

    it('drops the pending copy of a send that failed', () => {
      renderPanel(target)
      act(() => mocks.composer!.onMessageSent!('Too early', 'local-1', false))
      act(() => mocks.composer!.onMessageFailed!('local-1'))
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })

    it('starts over for another new thread on the same message', () => {
      const { show } = renderPanel(target)
      act(() => mocks.composer!.onMessageSent!('First reply', 'local-1', false))
      show({ view: 'new', key: 'draft-2', anchor })
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })
  })

  describe('an existing thread', () => {
    const target: ThreadTarget = { view: 'thread', threadId: 'child-1' }

    it('is the child session in the main chat\'s list and composer', () => {
      mocks.threads = [thread()]
      mocks.parentMessages = [anchor]
      renderPanel(target)
      expect(screen.getByRole('heading')).toHaveTextContent('About the invoice')
      expect(mocks.list).toMatchObject({ sessionId: 'child-1', agentSlug: 'agent-1', readOnly: false })
      expect(mocks.composer).toMatchObject({ sessionId: 'child-1', agentSlug: 'agent-1' })
      expect(screen.getByTestId('thread-source')).toHaveTextContent('Summary The invoice was sent.')
    })

    it('jumps to the message it is on in the main chat', async () => {
      mocks.threads = [thread()]
      renderPanel(target)
      await userEvent.click(screen.getByTestId('thread-source'))
      const { search } = mocks.navigate.mock.calls[0][0] as { search: (prev: Record<string, unknown>) => Record<string, unknown> }
      expect(search({ other: 1 })).toEqual({ other: 1, message: 'anchor-1' })
    })

    it('marks an unread thread read once it is open, then reads the list again', async () => {
      mocks.threads = [thread({ hasUnread: true })]
      renderPanel(target)
      await waitFor(() => expect(mocks.refetchThreads).toHaveBeenCalled())
      expect(mocks.markNotificationsRead).toHaveBeenCalledWith('child-1')
      expect(mocks.setMarkedUnread).toHaveBeenCalledWith({ sessionId: 'child-1', agentSlug: 'agent-1', markedUnread: false })
    })

    it('leaves a read thread alone', () => {
      mocks.threads = [thread()]
      renderPanel(target)
      expect(mocks.markNotificationsRead).not.toHaveBeenCalled()
      expect(mocks.setMarkedUnread).not.toHaveBeenCalled()
    })

    it('renames through the session rename', async () => {
      mocks.threads = [thread()]
      renderPanel(target)
      await userEvent.click(screen.getByRole('button', { name: 'Rename thread' }))
      const field = screen.getByRole('textbox', { name: 'Thread name' })
      await userEvent.clear(field)
      await userEvent.type(field, 'Invoice follow-up{Enter}')
      expect(mocks.rename).toHaveBeenCalledWith({ sessionId: 'child-1', agentSlug: 'agent-1', name: 'Invoice follow-up' }, expect.anything())
    })

    it('is read-only for a viewer: no composer, no rename', () => {
      mocks.canUseAgent = false
      mocks.threads = [thread()]
      renderPanel(target)
      expect(mocks.list).toMatchObject({ sessionId: 'child-1', readOnly: true })
      expect(screen.queryByTestId('message-input')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Rename thread' })).toBeNull()
    })
  })
})
