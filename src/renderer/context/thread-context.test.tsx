// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, it, vi, expect } from 'vitest'
import { ThreadProvider } from './thread-context'
import { threadSummaryKey } from '@renderer/hooks/use-session-threads'

const { navigate, open, toast, apiFetch, search } = vi.hoisted(() => ({
  navigate: vi.fn(), open: vi.fn(), toast: vi.fn(), apiFetch: vi.fn(), search: vi.fn(),
}))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({}) }))
vi.mock('@tanstack/react-router', () => ({ useLocation: () => null, useNavigate: () => navigate, useSearch: search }))
vi.mock('@renderer/lib/api', () => ({ apiFetch }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@renderer/hooks/use-side-chats', () => ({ useSideChats: () => ({ parentFor: (id: string) => ({ id }) }) }))
vi.mock('@renderer/components/layout/content-shell', () => ({ useHeaderTraySlot: () => null }))
vi.mock('./session-tray-context', () => ({
  useSessionTray: () => ({}), useTrayState: () => ({ tabs: [] }), useRequiredTray: () => ({ openUtility: open }),
}))
vi.mock('./user-context', () => ({ useUser: () => ({ user: { id: 'viewer' } }) }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const row = { discussionId: 'discussion', childId: 'child', anchorMessageUuid: 'source', replyCount: 1, unreadCount: 1 }
function mount(age: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(threadSummaryKey('agent', 'main', 'viewer'), new Map(), { updatedAt: Date.now() - age })
  const tree = () => (
    <QueryClientProvider client={client}>
      <ThreadProvider sessionId="main" agentSlug="agent" canReply>{null}</ThreadProvider>
    </QueryClientProvider>
  )
  const ui = render(tree())
  return () => ui.rerender(tree())
}

it.each(['agent', 'teammate'])('waits for a fresh summary before consuming the %s link', async kind => {
  const result = Promise.withResolvers<Response>()
  apiFetch.mockReturnValueOnce(result.promise)
  search.mockReturnValue(kind === 'agent' ? { childSessionId: 'child' } : { discussionId: 'discussion' })
  mount(kind === 'agent' ? 0 : 60_000)
  expect(navigate).not.toHaveBeenCalled()
  expect(toast).not.toHaveBeenCalled()
  await act(async () => result.resolve(Response.json({ threads: [row] })))
  await waitFor(() => expect(open).toHaveBeenCalledWith('threads', expect.objectContaining({ id: 'discussion' })))
  expect(apiFetch).toHaveBeenCalledTimes(1)
  expect(navigate).toHaveBeenCalledTimes(1)
})

it('consumes only the latest target and reports a confirmed miss once', async () => {
  const result = Promise.withResolvers<Response>()
  apiFetch.mockReturnValue(result.promise)
  search.mockReturnValue({ discussionId: 'discussion' })
  const rerender = mount(0)
  search.mockReturnValue({ discussionId: 'gone' })
  rerender()
  await act(async () => result.resolve(Response.json({ threads: [row] })))
  await waitFor(() => expect(toast).toHaveBeenCalledWith('Thread unavailable'))
  expect(open).not.toHaveBeenCalled()
  expect(navigate).toHaveBeenCalledTimes(1)
})

it('keeps the link on a transport failure and lets the viewer retry', async () => {
  apiFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ threads: [row] }))
  search.mockReturnValue({ discussionId: 'discussion' })
  mount(0)
  await waitFor(() => expect(toast).toHaveBeenCalledWith('Could not load thread', expect.anything()))
  expect(navigate).not.toHaveBeenCalled()
  await act(async () => { await toast.mock.calls[0][1].action.onClick() })
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
  expect(navigate).toHaveBeenCalledTimes(1)
})
