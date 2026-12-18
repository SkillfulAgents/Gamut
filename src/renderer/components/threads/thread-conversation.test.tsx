// @vitest-environment jsdom
// One thread in the drawer, with its real reply box: who a reply reaches, the
// suggested agent, how soon a reply shows, and how people and the agent are drawn.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiMessage } from '@shared/lib/types/api'
import { selectAllMarkdownComposer } from '@renderer/components/messages/markdown-composer-editor'
import { useDraftsStore, type ComposerDraft } from '@renderer/context/drafts-context'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import { renderWithProviders } from '@renderer/test/test-utils'
import { ThreadConversation } from './thread-conversation'

type Sent = { sessionId: string; content: string; shouldQuery?: boolean }
const mocks = vi.hoisted(() => ({
  /** The transcript of each session, by id. */
  transcripts: {} as Record<string, unknown[]>,
  stream: { streamingMessage: null as string | null, isActive: false, isWaitingBackground: false, backgroundTasks: [], typingUsers: [], peerUserMessages: [] as unknown[], discardedCommandUuids: [] as string[] },
  send: vi.fn(),
  createThread: vi.fn(),
  interrupt: vi.fn(),
  removePeer: vi.fn(),
}))

vi.mock('@renderer/hooks/use-messages', () => ({
  useMessages: (sessionId: string | null) => ({ data: sessionId ? mocks.transcripts[sessionId] : undefined, hasOlder: false, isError: false }),
  useSendMessage: () => ({ mutateAsync: mocks.send, isPending: false }),
  useUploadFile: () => ({ mutateAsync: vi.fn() }),
  useUploadFolder: () => ({ mutateAsync: vi.fn() }),
  useInterruptSession: () => ({ mutate: mocks.interrupt, isPending: false }),
}))
vi.mock('@renderer/hooks/use-message-stream', () => ({ useMessageStream: () => mocks.stream, removePeerUserMessage: mocks.removePeer, consumeDiscardedCommand: vi.fn() }))
vi.mock('@renderer/hooks/use-session-threads', () => ({ useCreateThread: () => ({ mutateAsync: mocks.createThread, isPending: false }), useThreadOnShow: vi.fn() }))
vi.mock('@renderer/hooks/use-sessions', () => ({ useSetSessionMarkedUnread: () => ({ mutateAsync: vi.fn() }) }))
vi.mock('@renderer/hooks/use-notifications', () => ({ useMarkSessionNotificationsRead: () => ({ mutateAsync: vi.fn() }) }))
vi.mock('@renderer/hooks/use-secrets', () => ({ useAgentSecrets: () => ({ data: [] }) }))
vi.mock('@renderer/hooks/use-runtime-status', () => ({ useRuntimeStatus: () => ({ data: { runtimeReadiness: { status: 'READY' } }, isPending: false }) }))
vi.mock('@renderer/hooks/use-agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/hooks/use-agents')>()),
  useAgent: () => ({ data: { slug: 'agent-1', name: 'Scout' } }),
  useAgents: () => ({ data: [{ slug: 'agent-1', displaySlug: 'agent-1', name: 'Scout' }, { slug: 'helper-b', displaySlug: 'helper-b', name: 'Helper B' }] }),
}))
vi.mock('@renderer/context/connectivity-context', () => ({
  useIsOnline: () => true,
  ConnectivityProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@renderer/context/analytics-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/context/analytics-context')>()),
  useAnalyticsTracking: () => ({ track: vi.fn() }),
}))
vi.mock('@shared/lib/tools/requests/use-pending-requests', () => ({ usePendingRequests: () => ({ items: [], count: 0 }) }))
vi.mock('@renderer/context/session-background-tasks-context', () => ({ SessionBackgroundTasksProvider: ({ children }: { children: ReactNode }) => children }))
vi.mock('@renderer/components/provider-error/provider-error-placement', () => ({ ProviderErrorPlacement: ({ children }: { children: ReactNode }) => children }))
vi.mock('@renderer/components/messages/agent-activity-indicator', () => ({ AgentActivityIndicator: () => null }))

const at = new Date('2026-12-17T10:00:00.000Z')
const agentAnswer: ApiMessage = { id: 'anchor-1', type: 'assistant', content: { text: 'We could pilot it for two weeks.' }, toolCalls: [], createdAt: at }
const personMessage: ApiMessage = { id: 'anchor-2', type: 'user', content: { text: 'Can we run a pilot?' }, toolCalls: [], createdAt: at }
const maya = '[[user:maya-id|Maya]]'
const scout = '[[agent:agent-1|Scout]]'

const thread = (overrides: Partial<SessionThread> = {}): SessionThread => ({
  id: 'child-1', anchorMessageUuid: 'anchor-1', name: 'Pilot', lastActivityAt: at.toISOString(),
  isActive: false, isAwaitingInput: false, hasUnread: false, ...overrides,
})

/** Puts a draft where the reply box will look for it, as an earlier visit would have left it. */
function Draft({ at: key, draft }: { at: string; draft: ComposerDraft }) {
  const drafts = useDraftsStore()
  useEffect(() => { drafts.update(key, draft) }, [drafts, key, draft])
  return null
}

interface Shown { anchor?: ApiMessage; threadId?: string | null; agentJoined?: boolean; draft?: string; canReply?: boolean }
function conversation({ anchor = agentAnswer, threadId = null, agentJoined = false, canReply = true }: Shown, onThreadCreated = vi.fn()) {
  return (
    <ThreadConversation
      agentSlug="agent-1"
      parentSessionId="parent-1"
      threadId={threadId}
      thread={threadId ? thread({ id: threadId, agentJoined }) : undefined}
      anchorMessageUuid={anchor.id}
      anchor={anchor}
      canReply={canReply}
      onThreadCreated={onThreadCreated}
      onRead={vi.fn()}
    />
  )
}
function show(shown: Shown = {}) {
  const onThreadCreated = vi.fn()
  const key = shown.threadId ? `session:${shown.threadId}` : `session:thread:parent-1:${(shown.anchor ?? agentAnswer).id}`
  const view = renderWithProviders(
    <>
      {shown.draft !== undefined && <Draft at={key} draft={{ text: shown.draft }} />}
      {conversation(shown, onThreadCreated)}
    </>,
  )
  return { ...view, onThreadCreated }
}
const input = () => screen.getByTestId('thread-reply-input')
const sendButton = () => screen.getByTestId('thread-send-button')
const sent = (call = 0) => mocks.send.mock.calls[call][0] as Sent

describe('ThreadConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.transcripts = {}
    mocks.stream = { streamingMessage: null, isActive: false, isWaitingBackground: false, backgroundTasks: [], typingUsers: [], peerUserMessages: [], discardedCommandUuids: [] }
    mocks.createThread.mockResolvedValue({ id: 'child-1', anchorMessageUuid: 'anchor-1', name: 'Pilot' })
    mocks.send.mockResolvedValue({ success: true, uuid: 'uuid-1', queued: false })
  })

  describe('the suggested agent', () => {
    it('starts a new reply to the agent\'s message addressed to the agent, which alone says nothing to send', () => {
      show()
      expect(within(input()).getByTestId('agent-mention')).toHaveTextContent('@Scout')
      expect(sendButton()).toBeDisabled()
      expect(input()).toHaveAttribute('placeholder', 'Reply…')
    })

    it('starts blank when replying to a person, and in a thread that exists', () => {
      const { unmount } = show({ anchor: personMessage })
      expect(input()).toHaveTextContent('')
      unmount()
      show({ threadId: 'child-1', agentJoined: true })
      expect(input()).toHaveTextContent('')
    })

    it('stays removed for that reply when the drawer is closed and the reply opened again', async () => {
      const view = show()
      expect(selectAllMarkdownComposer(input())).toBe(true)
      await userEvent.setup().keyboard('{Backspace}')
      expect(input()).toHaveTextContent('')

      // Closed and opened again: a new reply box on the same draft.
      view.rerender(<></>)
      view.rerender(conversation({}))
      expect(within(input()).queryByTestId('agent-mention')).toBeNull()
      expect(input()).toHaveTextContent('')
    })

    it('gives way to a draft, and comes back for the next new reply once that one was sent', async () => {
      const view = show({ draft: 'Just between us' })
      await waitFor(() => expect(input()).toHaveTextContent('Just between us'))
      expect(within(input()).queryByTestId('agent-mention')).toBeNull()

      await userEvent.click(sendButton())
      await waitFor(() => expect(mocks.send).toHaveBeenCalled())
      // Another new thread on the same message: nothing is left of the first one's draft.
      view.rerender(<></>)
      view.rerender(conversation({}))
      expect(within(input()).getByTestId('agent-mention')).toHaveTextContent('@Scout')
    })
  })

  describe('who a reply reaches', () => {
    it.each<{ case: string; agentJoined: boolean; draft: string; runs: boolean; content: RegExp }>([
      { case: 'nobody but people before the agent has joined', agentJoined: false, draft: 'Does Tuesday work?', runs: false, content: /^Does Tuesday work\?$/ },
      { case: 'the agent when the reply carries its chip', agentJoined: false, draft: `${scout} what would it cost?`, runs: true, content: /^@Scout what would it cost\?$/ },
      { case: 'the agent for its chip anywhere in the reply', agentJoined: false, draft: `ok ${scout} please summarize`, runs: true, content: /^ok @Scout please summarize$/ },
      { case: 'nobody for the agent\'s name typed as text', agentJoined: false, draft: '@Scout what would it cost?', runs: false, content: /^@Scout what would it cost\?$/ },
      { case: 'the agent for a plain reply once it has joined', agentJoined: true, draft: 'And how long?', runs: true, content: /^And how long\?$/ },
      { case: 'only the teammate it opens on, even with the agent named later', agentJoined: true, draft: `${maya} ask ${scout} later`, runs: false, content: /^@Maya ask @Scout later\n\n\[Mentioned:\]\n- @Maya: teammate \(user id maya-id\)\n\(This message only notifies/ },
      { case: 'the agent when a teammate is named in the middle', agentJoined: true, draft: `thanks, ${maya} is checking`, runs: true, content: /^thanks, @Maya is checking\n\n\[Mentioned:\]\n- @Maya: teammate \(user id maya-id\)$/ },
    ])('$case', async ({ agentJoined, draft, runs, content }) => {
      show({ threadId: 'child-1', agentJoined, draft })
      await waitFor(() => expect(sendButton()).toBeEnabled())
      await userEvent.click(sendButton())

      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce())
      expect(sent().sessionId).toBe('child-1')
      // The ordinary send, with `shouldQuery: false` as the only word on who it is for.
      if (runs) expect(sent()).not.toHaveProperty('shouldQuery')
      else expect(sent().shouldQuery).toBe(false)
      // The agent's own chip is its name to it: never an agent to call.
      expect(sent().content).toMatch(content)
      expect(sent().content).not.toContain('agent, slug')
      expect(mocks.createThread).not.toHaveBeenCalled()
    })

    it('reaches the agent with a plain reply right after this window asked it in, before the thread list says so', async () => {
      const user = userEvent.setup()
      show({ threadId: 'child-1', agentJoined: false, draft: `${scout} what would it cost?` })
      await waitFor(() => expect(sendButton()).toBeEnabled())
      await user.click(sendButton())
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce())

      await user.type(input(), 'and how long?{Enter}')
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2))
      expect(sent(1)).not.toHaveProperty('shouldQuery')
    })

    it('says under the reply box that a reply opening on a teammate is not for the agent', async () => {
      show({ threadId: 'child-1', agentJoined: true, draft: `${maya} can you check?` })
      expect(await screen.findByTestId('mention-notify-only-hint')).toHaveTextContent('Message ignored by agent')
    })
  })

  describe('sending', () => {
    it('clears the reply box and shows the reply at once, then creates the thread and sends behind it', async () => {
      let created!: (thread: { id: string }) => void
      mocks.createThread.mockReturnValue(new Promise((resolve) => { created = resolve }))
      const { onThreadCreated } = show({ anchor: personMessage })

      await userEvent.type(input(), 'First reply{Enter}')
      // Nothing has answered: no thread exists and nothing was sent.
      expect(mocks.createThread).toHaveBeenCalledExactlyOnceWith({ agentSlug: 'agent-1', parentSessionId: 'parent-1', anchorMessageUuid: 'anchor-2' })
      expect(mocks.send).not.toHaveBeenCalled()
      expect(input()).toHaveTextContent('')
      expect(screen.getByTestId('thread-reply')).toHaveTextContent('First reply')

      await act(async () => created({ id: 'child-1' }))
      await waitFor(() => expect(onThreadCreated).toHaveBeenCalledWith('child-1'))
      expect(sent()).toMatchObject({ sessionId: 'child-1', content: 'First reply', shouldQuery: false })
      expect(screen.getAllByTestId('thread-reply')).toHaveLength(1)
    })

    it('shows the reply once when the transcript catches up', async () => {
      mocks.transcripts['child-1'] = []
      const view = show({ threadId: 'child-1', agentJoined: true })
      await userEvent.type(input(), 'And how long?{Enter}')
      await waitFor(() => expect(mocks.send).toHaveBeenCalled())
      expect(screen.getAllByTestId('thread-reply')).toHaveLength(1)

      mocks.transcripts['child-1'] = [{ id: 'uuid-1', type: 'user', content: { text: 'And how long?' }, toolCalls: [], createdAt: new Date() }]
      view.rerender(conversation({ threadId: 'child-1', agentJoined: true }))
      await waitFor(() => expect(screen.getByTestId('thread-replies').querySelector('[data-message-id="uuid-1"]')).not.toBeNull())
      expect(screen.getAllByTestId('thread-reply')).toHaveLength(1)
    })

    describe('until the transcript holds it', () => {
      /** A row of the thread's transcript, stamped by a server whose clock this window knows nothing of. */
      const row = (id: string, text: string, createdAt: Date): ApiMessage => ({ id, type: 'user', content: { text }, toolCalls: [], createdAt })
      const never = new Promise<never>(() => {})
      const anHourAgo = () => new Date(Date.now() - 3_600_000)
      const inAnHour = () => new Date(Date.now() + 3_600_000)
      /** What the list shows, by the id each entry stands under: a transcript row's, or a waiting reply's own. */
      const entries = () => [...screen.getByTestId('thread-replies').querySelectorAll<HTMLElement>('[data-message-id]')].map((entry) => entry.dataset.messageId)
      const shows = async (view: ReturnType<typeof show>, transcript: ApiMessage[]) => {
        mocks.transcripts['child-1'] = transcript
        view.rerender(conversation({ threadId: 'child-1', agentJoined: true }))
        // Once more after the list has settled: what a row was found to be must hold from one render to the next.
        await act(async () => {})
        view.rerender(conversation({ threadId: 'child-1', agentJoined: true }))
      }

      it.each<{ case: string; delivered: unknown[] }>([
        { case: 'that joined a running turn, so neither row has the id its reply was given', delivered: [{ success: true, uuid: 'uuid-1', queued: true }, { success: true, uuid: 'uuid-2', queued: true }] },
        { case: 'the second still on its way when the row of the first lands', delivered: [{ success: true, uuid: 'row-1', queued: false }, never] },
        { case: 'neither answered yet', delivered: [never] },
      ])('keeps two identical replies as two entries until each has a row of its own: $case', async ({ delivered }) => {
        mocks.transcripts['child-1'] = []
        mocks.send.mockReset()
        for (const result of delivered) mocks.send.mockReturnValueOnce(result)
        const view = show({ threadId: 'child-1', agentJoined: true })
        await userEvent.type(input(), 'ok{Enter}')
        await userEvent.type(input(), 'ok{Enter}')
        await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(delivered.length))
        expect(entries()).toHaveLength(2)

        await shows(view, [row('row-1', 'ok', inAnHour())])
        expect(entries()).toHaveLength(2)
        expect(entries()[0]).toBe('row-1')

        await shows(view, [row('row-1', 'ok', inAnHour()), row('row-2', 'ok', inAnHour())])
        expect(entries()).toEqual(['row-1', 'row-2'])
      })

      it('is not taken for a row that was there when it was sent, whatever time the row says', async () => {
        mocks.transcripts['child-1'] = [row('earlier', 'ok', inAnHour())]
        mocks.send.mockReturnValue(never)
        const view = show({ threadId: 'child-1', agentJoined: true })
        await userEvent.type(input(), 'ok{Enter}')
        expect(entries()).toHaveLength(2)

        await shows(view, [row('earlier', 'ok', inAnHour())])
        expect(entries()).toHaveLength(2)

        await shows(view, [row('earlier', 'ok', inAnHour()), row('row-1', 'ok', inAnHour())])
        expect(entries()).toEqual(['earlier', 'row-1'])
      })

      it('gives way to its row when the server\'s clock is behind this window\'s', async () => {
        mocks.transcripts['child-1'] = []
        mocks.send.mockResolvedValue({ success: true, uuid: 'uuid-1', queued: true })
        const view = show({ threadId: 'child-1', agentJoined: true })
        await userEvent.type(input(), 'ok{Enter}')
        await waitFor(() => expect(mocks.send).toHaveBeenCalled())

        await shows(view, [row('row-1', 'ok', anHourAgo())])
        expect(entries()).toEqual(['row-1'])
      })

      it('holds for another member\'s reply too: a later row is it, an earlier one is not, and its row is not also this window\'s reply', async () => {
        const maya = { id: 'maya-id', name: 'Maya', email: 'maya@example.test' }
        mocks.transcripts['child-1'] = [row('earlier', 'ok', inAnHour())]
        mocks.stream = { ...mocks.stream, peerUserMessages: [{ uuid: 'peer-1', content: 'ok', sender: maya, queued: true, receivedAt: Date.now() }] }
        mocks.send.mockReturnValue(never)
        const view = show({ threadId: 'child-1', agentJoined: true })
        expect(entries()).toEqual(['earlier', 'peer-1'])
        await userEvent.type(input(), 'ok{Enter}')
        expect(entries()).toHaveLength(3)
        expect(mocks.removePeer).not.toHaveBeenCalled()

        // One new row for two waiting replies: it is one of them, and the other waits on.
        await shows(view, [row('earlier', 'ok', inAnHour()), row('row-1', 'ok', anHourAgo())])
        expect(entries()).toEqual(['earlier', 'row-1', 'peer-1'])
        expect(mocks.removePeer).not.toHaveBeenCalled()

        await shows(view, [row('earlier', 'ok', inAnHour()), row('row-1', 'ok', anHourAgo()), row('row-2', 'ok', anHourAgo())])
        expect(mocks.removePeer).toHaveBeenCalledWith('child-1', 'peer-1')
      })
    })

    it('takes back a reply the runtime dropped with the turn it had joined', async () => {
      mocks.transcripts['child-1'] = []
      mocks.send.mockResolvedValue({ success: true, uuid: 'uuid-1', queued: true })
      const view = show({ threadId: 'child-1', agentJoined: true })
      await userEvent.type(input(), 'and the dates?{Enter}')
      await waitFor(() => expect(mocks.send).toHaveBeenCalled())
      expect(screen.getByTestId('thread-reply')).toHaveTextContent('and the dates?')

      mocks.stream = { ...mocks.stream, discardedCommandUuids: ['uuid-1'] }
      view.rerender(conversation({ threadId: 'child-1', agentJoined: true }))
      await waitFor(() => expect(screen.queryByTestId('thread-reply')).toBeNull())
      expect(input()).toHaveTextContent('and the dates?')
    })

    it('takes the next reply while the one before it is still on its way, and sends them in the order written', async () => {
      let created!: (thread: { id: string }) => void
      mocks.createThread.mockReturnValue(new Promise((resolve) => { created = resolve }))
      show({ anchor: personMessage })

      await userEvent.type(input(), 'First{Enter}')
      await userEvent.type(input(), 'Second{Enter}')
      // Neither has left: both show, and the reply box is free.
      expect(screen.getAllByTestId('thread-reply').map((entry) => entry.textContent)).toEqual([expect.stringContaining('First'), expect.stringContaining('Second')])
      expect(input()).toHaveTextContent('')
      expect(mocks.send).not.toHaveBeenCalled()

      await act(async () => created({ id: 'child-1' }))
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2))
      expect(mocks.createThread).toHaveBeenCalledOnce()
      expect([sent(0).content, sent(1).content]).toEqual(['First', 'Second'])
    })

    it('keeps a reply that did not go in the list, to send again or delete, and a retry does not create a second thread', async () => {
      mocks.send.mockRejectedValueOnce(new Error('A thread cannot start on an answer the agent has not finished'))
      show()
      await userEvent.type(input(), 'what would it cost?{Enter}')

      const failed = await screen.findByTestId('thread-reply-failed')
      // The reply box is not touched: it may hold the next reply by now.
      expect(input()).toHaveTextContent('')
      expect(screen.getByTestId('thread-reply')).toHaveTextContent('what would it cost?')

      await userEvent.click(within(failed).getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2))
      expect(mocks.createThread).toHaveBeenCalledOnce()
      // As it was written, the agent's chip included: the retry still reaches the agent.
      expect(sent(1)).toMatchObject({ sessionId: 'child-1', content: '@Scout what would it cost?' })
      expect(sent(1)).not.toHaveProperty('shouldQuery')
      await waitFor(() => expect(screen.queryByTestId('thread-reply-failed')).toBeNull())
    })

    it('removes a reply that did not go when it is deleted', async () => {
      mocks.send.mockRejectedValueOnce(new Error('offline'))
      show({ anchor: personMessage })
      await userEvent.type(input(), 'never mind{Enter}')

      await userEvent.click(within(await screen.findByTestId('thread-reply-failed')).getByRole('button', { name: 'Delete' }))
      expect(screen.queryByTestId('thread-reply')).toBeNull()
      expect(mocks.send).toHaveBeenCalledOnce()
    })

    it('puts a reply back in the reply box when it fails after the drawer has moved on from the thread', async () => {
      let fail!: (error: Error) => void
      mocks.send.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
      const view = show({ threadId: 'child-1' })
      await userEvent.type(input(), 'what would it cost?{Enter}')
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce())

      // Back to the list: no entry is left to offer the reply again.
      view.rerender(<></>)
      await act(async () => fail(new Error('offline')))

      view.rerender(conversation({ threadId: 'child-1' }))
      expect(input()).toHaveTextContent('what would it cost?')
      expect(screen.queryByTestId('thread-reply')).toBeNull()
    })
  })

  describe('the replies', () => {
    const mayaSender = { id: 'maya-id', name: 'Maya', email: 'maya@example.test' }
    const rows: ApiMessage[] = [
      { id: 'r1', type: 'user', content: { text: 'Does Tuesday work?' }, toolCalls: [], createdAt: at, sender: mayaSender },
      { id: 'r2', type: 'user', content: { text: '@Maya yes\n\n[Mentioned:]\n- @Maya: teammate (user id maya-id)\n(This message only notifies the teammates it tags. It is not a request to you, so do not act on it.)' }, toolCalls: [], createdAt: at, sender: { id: 'lee-id', name: 'Lee', email: 'lee@example.test' } },
      { id: 'r3', type: 'assistant', content: { text: 'Tuesday is free.' }, toolCalls: [], createdAt: at },
    ]

    it('draws people and the agent as one list of rows, each with its avatar, name and time, under the message the thread is on', () => {
      mocks.transcripts['child-1'] = rows
      show({ threadId: 'child-1', agentJoined: true })
      const list = screen.getByTestId('thread-replies')
      const entries = [...list.querySelectorAll<HTMLElement>('[data-testid="thread-parent"], [data-testid="thread-reply"], [data-testid="thread-agent-reply"]')]

      expect(entries.map((entry) => [entry.dataset.testid, entry.dataset.author, within(entry).getByTestId('thread-entry-author').textContent])).toEqual([
        ['thread-parent', 'agent', 'Scout'],
        ['thread-reply', 'person', 'Maya'],
        ['thread-reply', 'person', 'Lee'],
        ['thread-agent-reply', 'agent', 'Scout'],
      ])
      for (const entry of entries) {
        // One shape for everyone: the avatar first, then the name over the text. No bubble, and no side of its own.
        expect(entry.firstElementChild).toBe(entry.querySelector('[role="img"], svg, [data-agent-face]'))
        expect(entry.querySelector('time')).not.toBeNull()
        expect(entry.className).not.toMatch(/justify-end|items-end|flex-row-reverse|ml-auto/)
      }
      expect(within(entries[1]).getByRole('img', { name: 'Maya' })).toBeInTheDocument()
      expect(list).toHaveTextContent('3 replies')
      expect(list.querySelector('[data-testid="message-user"], [data-testid="message-assistant"]')).toBeNull()
      // The reply that opened on a teammate says the agent was left out of it.
      expect(within(list).getByTestId('mention-notified')).toHaveTextContent('Message ignored by agent')
    })

    it('shows the agent\'s answer as it is written, and Stop while it works', async () => {
      mocks.transcripts['child-1'] = rows
      mocks.stream = { ...mocks.stream, streamingMessage: 'Checking the calendar', isActive: true }
      show({ threadId: 'child-1', agentJoined: true })
      expect(screen.getByTestId('thread-streaming')).toHaveTextContent('Checking the calendar')

      await userEvent.click(screen.getByRole('button', { name: 'Stop Scout' }))
      expect(mocks.interrupt).toHaveBeenCalledWith({ sessionId: 'child-1', agentSlug: 'agent-1', scope: 'turn' })
    })

    it('shows another member\'s reply from the stream until the transcript holds it', () => {
      mocks.transcripts['child-1'] = rows
      mocks.stream = { ...mocks.stream, peerUserMessages: [{ uuid: 'p1', content: 'I can cover it.', sender: mayaSender, receivedAt: Date.now() }] }
      show({ threadId: 'child-1', agentJoined: true })
      const replies = screen.getAllByTestId('thread-reply')
      expect(replies).toHaveLength(3)
      expect(within(replies[2]).getByTestId('thread-entry-author')).toHaveTextContent('Maya')
      expect(replies[2]).toHaveTextContent('I can cover it.')
    })

    it('leaves out what nobody wrote: the marker the runtime leaves where a turn was stopped', () => {
      mocks.transcripts['child-1'] = [...rows, { id: 'r4', type: 'user', content: { text: '[Request interrupted by user]' }, toolCalls: [], createdAt: at }]
      show({ threadId: 'child-1', agentJoined: true })
      expect(screen.getAllByTestId('thread-reply')).toHaveLength(2)
      expect(screen.getByTestId('thread-replies')).not.toHaveTextContent('Request interrupted')
      expect(screen.getByTestId('thread-replies')).toHaveTextContent('3 replies')
    })

    it('is read-only for a viewer: the replies, and no reply box', () => {
      mocks.transcripts['child-1'] = rows
      show({ threadId: 'child-1', agentJoined: true, canReply: false })
      expect(screen.getAllByTestId('thread-reply')).toHaveLength(2)
      expect(screen.queryByTestId('thread-reply-input')).toBeNull()
    })
  })
})
