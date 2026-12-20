// @vitest-environment jsdom
// The Threads tab's frame: its header, the list of threads, and which thread it hands to the conversation.
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import type { ApiMessage } from '@shared/lib/types/api'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import type { ThreadConversation } from './thread-conversation'
import { ThreadPanel, type ThreadTarget } from './thread-panel'

const mocks = vi.hoisted(() => ({
  threads: undefined as SessionThread[] | undefined,
  threadsError: false,
  refetchThreads: vi.fn(),
  canUseAgent: true,
  navigate: vi.fn(),
  rename: vi.fn(),
  parentMessages: [] as ApiMessage[],
  session: undefined as { model?: string } | undefined,
  conversation: undefined as ComponentProps<typeof ThreadConversation> | undefined,
  closeTab: vi.fn(),
  insertComposerChip: vi.fn(),
  // What the tray's Threads tab holds now, which a callback from an earlier render cannot see in its props.
  trayTarget: null as ThreadTarget | null,
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@renderer/hooks/use-session-threads', () => ({
  useSessionThreads: () => ({ data: mocks.threads, isError: mocks.threadsError, refetch: mocks.refetchThreads }),
}))
vi.mock('@renderer/hooks/use-sessions', () => ({
  useSession: (id: string | null) => ({ data: id ? mocks.session : undefined }),
  useUpdateSessionName: () => ({ mutate: mocks.rename }),
}))
vi.mock('@renderer/hooks/use-settings', () => ({
  useModelSettings: () => ({ data: { llmProviderStatus: [{ catalog: [{ id: 'claude-opus-4-8', label: 'Opus 4.8', family: 'opus', isLatest: true }] }] } }),
}))
vi.mock('@renderer/hooks/use-messages', () => ({ useMessages: () => ({ data: mocks.parentMessages }) }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ canUseAgent: () => mocks.canUseAgent }) }))
vi.mock('@renderer/context/session-tray-context', () => ({
  useSessionTray: () => ({ snapshot: () => ({ tabs: [{ kind: 'utility', id: 'threads', key: 'threads-tab', target: mocks.trayTarget }] }), close: mocks.closeTab }),
}))
vi.mock('@renderer/components/messages/markdown-composer-editor', () => ({ insertComposerChip: mocks.insertComposerChip }))
// The conversation is tested on its own. This stands in to show what the panel hands it.
vi.mock('./thread-conversation', () => ({
  ThreadConversation: (props: ComponentProps<typeof ThreadConversation>) => {
    mocks.conversation = props
    return <div data-testid="thread-conversation" data-thread={props.threadId ?? ''} />
  },
}))

const anchor: ApiMessage = { id: 'anchor-1', type: 'assistant', content: { text: 'The invoice was sent.' }, toolCalls: [], createdAt: new Date() }
const thread = (overrides: Partial<SessionThread> = {}): SessionThread => ({
  id: 'child-1', anchorMessageUuid: 'anchor-1', name: 'About the invoice',
  lastActivityAt: '2026-12-17T10:05:00.000Z', isActive: false, isAwaitingInput: false, hasUnread: false, ...overrides,
})

function renderPanel(target: ThreadTarget | null) {
  const openDetail = vi.fn()
  const panel = (next: ThreadTarget | null) => {
    mocks.trayTarget = next
    return <ThreadPanel agentSlug="agent-1" sessionId="parent-1" target={next} openDetail={openDetail} />
  }
  const view = render(panel(target))
  return { openDetail, show: (next: ThreadTarget | null) => view.rerender(panel(next)) }
}
const button = (name: string) => screen.getByRole('button', { name })
/** The header's New thread: a thread can itself be titled "New thread", so it is found by what it says it does. */
const newThread = () => screen.queryByTitle('Start another thread from the original message')

describe('ThreadPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.threads = undefined
    mocks.threadsError = false
    mocks.canUseAgent = true
    mocks.parentMessages = []
    mocks.session = undefined
    mocks.conversation = undefined
  })

  describe('the list', () => {
    it('names each thread, in the order the server gives, with what is happening in it', async () => {
      mocks.threads = [
        thread({ id: 'child-2', name: 'Which carrier?', isActive: true, hasUnread: true }),
        thread({ id: 'child-3', name: 'Needs you', isAwaitingInput: true, isActive: true }),
        thread(),
      ]
      const { openDetail } = renderPanel(null)
      expect(screen.getByRole('heading')).toHaveTextContent('Threads')
      const rows = screen.getAllByTestId('thread-row')
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringMatching(/^Which carrier\?Working… · Unread/),
        expect.stringMatching(/^Needs youNeeds input/),
        expect.stringMatching(/^About the invoice/),
      ])
      // Every thread, so there is nowhere to go back to and no message to start another on.
      expect(screen.queryByRole('button', { name: 'Back to threads' })).toBeNull()
      expect(newThread()).toBeNull()
      await userEvent.click(rows[2])
      expect(openDetail).toHaveBeenCalledWith({ view: 'thread', threadId: 'child-1' })
    })

    it('narrows to one message\'s threads, with the way back to all of them and a new thread on that message', async () => {
      mocks.threads = [thread(), thread({ id: 'child-2', anchorMessageUuid: 'anchor-2', name: 'Elsewhere' })]
      mocks.parentMessages = [anchor]
      const { openDetail } = renderPanel({ view: 'list', anchorMessageUuid: 'anchor-1' })
      expect(screen.getAllByTestId('thread-row')).toHaveLength(1)
      expect(screen.getByTestId('thread-row')).toHaveTextContent('About the invoice')
      await userEvent.click(button('Back to threads'))
      expect(openDetail).toHaveBeenCalledWith(null)
      await userEvent.click(newThread()!)
      expect(openDetail).toHaveBeenLastCalledWith({ view: 'new', key: expect.any(String), anchor })
    })

    it('says how to start one when there are none, and offers a retry when they did not load', async () => {
      mocks.threads = []
      const { show } = renderPanel(null)
      expect(screen.getByTestId('thread-panel')).toHaveTextContent('Hover over a message and choose Reply.')
      mocks.threads = undefined
      mocks.threadsError = true
      show(null)
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load threads.')
      await userEvent.click(button('Retry'))
      expect(mocks.refetchThreads).toHaveBeenCalled()
    })
  })

  describe('a new thread', () => {
    const target: ThreadTarget = { view: 'new', key: 'draft-1', anchor }

    it('hands the conversation the message to start on, with no session yet', () => {
      renderPanel(target)
      expect(screen.getByRole('heading')).toHaveTextContent('New thread')
      expect(mocks.conversation).toMatchObject({ agentSlug: 'agent-1', parentSessionId: 'parent-1', threadId: null, anchorMessageUuid: 'anchor-1', anchor, canReply: true })
      // Nothing to rename, and a second empty thread on the same message is not offered from an empty one.
      expect(screen.queryByRole('button', { name: 'Rename thread' })).toBeNull()
      expect(newThread()).toBeNull()
    })

    it('becomes the thread its first reply creates without remounting the conversation', () => {
      mocks.threads = []
      const { openDetail, show } = renderPanel(target)
      const conversation = screen.getByTestId('thread-conversation')
      mocks.conversation!.onThreadCreated('child-1')
      expect(openDetail).toHaveBeenCalledWith({ ...target, threadId: 'child-1' })

      mocks.threads = [thread()]
      show({ ...target, threadId: 'child-1' })
      // The same element: its reply box, pending replies and focus survive.
      expect(screen.getByTestId('thread-conversation')).toBe(conversation)
      expect(conversation).toHaveAttribute('data-thread', 'child-1')
      expect(screen.getByRole('heading')).toHaveTextContent('About the invoice')
    })

    it('leaves the drawer where the person went when the first reply lands after they left', () => {
      const { openDetail, show } = renderPanel(target)
      // The reply is still on its way: the composer holds the callback of the render it was sent from.
      const { onThreadCreated } = mocks.conversation!

      show(null)
      onThreadCreated('child-1')
      show({ view: 'new', key: 'draft-2', anchor })
      onThreadCreated('child-1')
      show({ view: 'thread', threadId: 'child-9' })
      onThreadCreated('child-1')
      expect(openDetail).not.toHaveBeenCalled()
    })

    it('starts over for another new thread on the same message', () => {
      const { show } = renderPanel(target)
      const conversation = screen.getByTestId('thread-conversation')
      show({ view: 'new', key: 'draft-2', anchor })
      expect(screen.getByTestId('thread-conversation')).not.toBe(conversation)
    })
  })

  describe('an existing thread', () => {
    const target: ThreadTarget = { view: 'thread', threadId: 'child-1' }

    it('hands the conversation the child session and the message it is on, with whether the agent has joined', () => {
      mocks.threads = [thread({ agentJoined: true })]
      mocks.parentMessages = [anchor]
      renderPanel(target)
      expect(screen.getByRole('heading')).toHaveTextContent('About the invoice')
      expect(mocks.conversation).toMatchObject({ threadId: 'child-1', anchorMessageUuid: 'anchor-1', anchor, thread: { agentJoined: true } })
    })

    it('goes back to all threads, or to its message\'s threads when there are several', async () => {
      mocks.threads = [thread()]
      const { openDetail, show } = renderPanel(target)
      await userEvent.click(button('Back to threads'))
      expect(openDetail).toHaveBeenLastCalledWith(null)

      mocks.threads = [thread(), thread({ id: 'child-2' })]
      show(target)
      await userEvent.click(button('Back to threads'))
      expect(openDetail).toHaveBeenLastCalledWith({ view: 'list', anchorMessageUuid: 'anchor-1' })
    })

    it('shows the original message in the main chat, starts another thread on it, and closes the tab', async () => {
      mocks.threads = [thread()]
      mocks.parentMessages = [anchor]
      const { openDetail } = renderPanel(target)
      await userEvent.click(button('Show original message'))
      const { search } = mocks.navigate.mock.calls[0][0] as { search: (prev: Record<string, unknown>) => Record<string, unknown> }
      expect(search({ other: 1 })).toEqual({ other: 1, message: 'anchor-1' })

      await userEvent.click(newThread()!)
      expect(openDetail).toHaveBeenCalledWith({ view: 'new', key: expect.any(String), anchor })
      await userEvent.click(button('Close thread panel'))
      expect(mocks.closeTab).toHaveBeenCalledWith('threads-tab')
    })

    it('says which model the thread runs on', async () => {
      mocks.threads = [thread()]
      mocks.session = { model: 'claude-opus-4-8' }
      renderPanel(target)
      await userEvent.hover(button('Thread model'))
      expect((await screen.findAllByText('Opus 4.8')).length).toBeGreaterThan(0)
    })

    it('renames through the session rename', async () => {
      mocks.threads = [thread()]
      renderPanel(target)
      await userEvent.click(button('Rename thread'))
      const field = screen.getByRole('textbox', { name: 'Thread title' })
      await userEvent.clear(field)
      await userEvent.type(field, 'Invoice follow-up{Enter}')
      // The list reads itself again when the server says the thread changed: nothing is refetched here.
      expect(mocks.rename).toHaveBeenCalledWith({ sessionId: 'child-1', agentSlug: 'agent-1', name: 'Invoice follow-up' })
      expect(mocks.refetchThreads).not.toHaveBeenCalled()
      expect(within(screen.getByTestId('thread-panel')).queryByRole('textbox', { name: 'Thread title' })).toBeNull()
    })

    it('is read-only for a viewer: no rename, no new thread, no Reply in main', () => {
      mocks.canUseAgent = false
      mocks.threads = [thread()]
      mocks.parentMessages = [anchor]
      renderPanel(target)
      expect(mocks.conversation).toMatchObject({ threadId: 'child-1', canReply: false })
      expect(screen.queryByRole('button', { name: 'Rename thread' })).toBeNull()
      expect(newThread()).toBeNull()
      expect(screen.queryByTestId('reply-in-main')).toBeNull()
    })

    it('brings the thread into the main chat: its chip goes in at the session\'s message box caret and the drawer closes', async () => {
      mocks.threads = [thread()]
      mocks.parentMessages = [anchor]
      // As on the session page: the drawer beside the footer that holds the session's message box.
      const page = document.body.appendChild(document.createElement('div'))
      page.dataset.testid = 'file-preview-container'
      page.innerHTML = '<div data-composer-footer><div data-composer-input contenteditable="true"></div></div><div></div>'
      const composer = page.querySelector('[data-composer-input]')
      mocks.trayTarget = target
      render(<ThreadPanel agentSlug="agent-1" sessionId="parent-1" target={target} openDetail={vi.fn()} />, { container: page.lastElementChild as HTMLElement })

      await userEvent.click(button('Reply in main'))
      expect(mocks.closeTab).toHaveBeenCalledWith('threads-tab')
      expect(mocks.insertComposerChip).toHaveBeenCalledExactlyOnceWith(composer, { kind: 'thread', referent: 'child-1', label: 'About the invoice' })
      page.remove()
    })
  })
})
