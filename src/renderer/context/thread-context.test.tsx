// @vitest-environment jsdom
import { render, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { ApiMessage } from '@shared/lib/types/api'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import { SessionTray } from '@renderer/components/tray/session-tray'
import { SessionTrayProvider, useRequiredTray } from './session-tray-context'
import { ThreadProvider, WithoutThreads, useThreads } from './thread-context'

const mocks = vi.hoisted(() => ({
  threads: [] as SessionThread[] | undefined,
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate, useSearch: () => mocks.search }))
vi.mock('@renderer/hooks/use-session-threads', () => ({ useSessionThreads: () => ({ data: mocks.threads }) }))
// The drawer's panels are not under test, and loading them would load the whole chat.
vi.mock('@renderer/components/tray/tray-residents', () => ({ trayResidents: [] }))

const thread = (id: string, anchorMessageUuid: string): SessionThread => ({
  id, anchorMessageUuid, name: null, createdAt: '2026-12-17T10:00:00.000Z', lastActivityAt: '2026-12-17T10:05:00.000Z',
  isActive: false, isAwaitingInput: false, hasUnread: false,
})
const message: ApiMessage = { id: 'anchor-1', type: 'user', content: { text: 'Send the invoice' }, toolCalls: [], createdAt: new Date() }

function renderThreads(sessionId: string | null = 'parent-1', canReply = true) {
  let tray!: SessionTray
  function Capture({ children }: { children: ReactNode }) {
    tray = useRequiredTray()
    return children
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SessionTrayProvider agentSlug="agent-1" sessionId={sessionId}>
      <Capture><ThreadProvider agentSlug="agent-1" sessionId={sessionId} canReply={canReply}>{children}</ThreadProvider></Capture>
    </SessionTrayProvider>
  )
  const { result } = renderHook(() => useThreads(), { wrapper })
  const front = () => {
    const { tabs, selected } = tray.snapshot()
    const tab = tabs.find((entry) => entry.key === selected)
    return tab?.kind === 'utility' ? { id: tab.id, target: tab.target } : undefined
  }
  return { threads: result, front }
}

describe('ThreadProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.threads = []
    mocks.search = {}
  })

  it('groups the session\'s threads under the message each is on', () => {
    mocks.threads = [thread('child-1', 'anchor-1'), thread('child-2', 'anchor-2'), thread('child-3', 'anchor-1')]
    const { threads } = renderThreads()
    expect(threads.current?.threadsByAnchor.get('anchor-1')?.map((entry) => entry.id)).toEqual(['child-1', 'child-3'])
    expect(threads.current?.threadsByAnchor.get('anchor-2')).toHaveLength(1)
    expect(threads.current?.canReply).toBe(true)
  })

  it('offers no Reply to a viewer, or before the server has answered with the list', () => {
    expect(renderThreads('parent-1', false).threads.current?.canReply).toBe(false)
    mocks.threads = undefined
    expect(renderThreads().threads.current?.canReply).toBe(false)
  })

  it('opens a thread, a message\'s threads, and a new thread in the drawer', () => {
    const { threads, front } = renderThreads()
    threads.current!.openThread('child-1')
    expect(front()).toEqual({ id: 'threads', target: { view: 'thread', threadId: 'child-1' } })
    threads.current!.openThreadList('anchor-1')
    expect(front()).toEqual({ id: 'threads', target: { view: 'list', anchorMessageUuid: 'anchor-1' } })
    threads.current!.startThread(message)
    expect(front()).toEqual({ id: 'threads', target: { view: 'new', key: expect.any(String), anchor: message } })
  })

  it('opens the thread a link names, then drops it from the URL', () => {
    mocks.search = { thread: 'child-9', message: 'kept' }
    const { front } = renderThreads()
    expect(front()).toEqual({ id: 'threads', target: { view: 'thread', threadId: 'child-9' } })
    const { search, replace } = mocks.navigate.mock.calls[0][0] as { search: (prev: Record<string, unknown>) => Record<string, unknown>; replace: boolean }
    expect(replace).toBe(true)
    expect(search(mocks.search)).toEqual({ thread: undefined, message: 'kept' })
  })

  it('has no threads before the session exists, in a thread\'s own drawer, or without a drawer', () => {
    expect(renderThreads(null).threads.current).toBeNull()
    const inDrawer = renderHook(() => useThreads(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SessionTrayProvider agentSlug="agent-1" sessionId="parent-1">
          <ThreadProvider agentSlug="agent-1" sessionId="parent-1" canReply><WithoutThreads>{children}</WithoutThreads></ThreadProvider>
        </SessionTrayProvider>
      ),
    })
    expect(inDrawer.result.current).toBeNull()
    // No tray above it: its children render as they are.
    const { container } = render(<ThreadProvider agentSlug="agent-1" sessionId="parent-1" canReply><p>chat</p></ThreadProvider>)
    expect(container).toHaveTextContent('chat')
  })
})
