// @vitest-environment jsdom
import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { apiFetch } from '@renderer/lib/api'
import { useMarkThreadRead, useThreadSummaryQuery } from './use-session-threads'
import { hasThreadSource, useSideChats, useThreadPage } from './use-side-chats'

vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ user: { id: 'viewer' } }) }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('loads one compact projection, pages only on request and acknowledges without another GET', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const root = '/api/agents/agent/sessions/main/threads'
  const id = 'child-999'
  const anchorMessageUuid = crypto.randomUUID()
  client.setQueryData(['messages', 'main', 'agent'], {
    messages: Array.from({ length: 101 }, (_, i) => ({
      id: i === 100 ? anchorMessageUuid : 'source-' + i,
      type: 'assistant',
      content: { text: '**Original source**' },
    })),
  })
  const requests: string[] = []
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const path = String(url).split('?')[0]
    const query = String(url).slice(path.length)
    if (init?.method === 'POST') {
      expect(path).toBe(root + '/thread-999/read')
      expect(JSON.parse(String(init.body))).toEqual({ throughAgentMessageUuid: expect.any(String) })
    }
    else if (path.endsWith('/threads')) {
      requests.push('badges')
      return Response.json({ threads: Array.from({ length: 1000 }, (_, i) => ({
        discussionId: 'thread-' + i,
        childId: 'child-' + i,
        anchorMessageUuid: i < 100 ? 'source-' + i : anchorMessageUuid,
        replyCount: 3,
        unreadCount: 2,
        agentUnreadCount: 1,
        lastAgentMessageUuid: 'latest',
      })) })
    }
    else expect(path).toBe('/api/agents/agent/sessions/main/threads/page')
    requests.push(init?.method === 'POST' ? path.slice(root.length) : query)
    if (init?.method === 'POST') return Response.json({ success: true })
    return Response.json({
      chats: [
        {
          id: query.includes('cursor') ? 'b' : 'a',
          anchorMessageUuid,
          replyCount: 2,
          lastActivity: '2026-12-01',
          preview: 'Example',
          lastMessageUuid: 'latest',
          isActive: false,
          isAwaitingInput: false,
          unreadCount: 1,
          participants: [],
        },
      ],
      nextCursor: query === '' ? 'a' : null,
    })
  })
  const { result, rerender, unmount } = renderHook(
    ({ session, open, search }) => {
      const side = useSideChats('agent', session, 'viewer')
      return { side, read: useMarkThreadRead('agent', session), summaries: useThreadSummaryQuery('agent', session).data, page: useThreadPage(side, open, { search }) }
    },
    { wrapper, initialProps: { session: '', open: false, search: '' } },
  )
  try {
    expect(requests).toEqual([])
    const main = { session: 'main', open: false, search: '' }
    rerender(main)
    await waitFor(() => expect(result.current.summaries?.size).toBe(1000))
    expect(requests).toEqual(['badges'])
    expect(hasThreadSource(result.current.side.parentFor('unloaded'))).toBe(false)
    expect(result.current.summaries?.get('thread-999')?.replyCount).toBe(3)
    rerender({ ...main, open: true })
    await waitFor(() => expect(result.current.page.hasNextPage).toBe(true))
    expect(requests).toHaveLength(2)
    expect(result.current.page.chats[0].title).toBe('Original source')
    await act(async () => {
      await result.current.page.fetchNextPage()
    })
    await waitFor(() => expect(result.current.page.chats.map((row) => row.id)).toEqual(['a', 'b']))
    expect(requests.at(-1)).toBe('?cursor=a')
    rerender({ ...main, open: true, search: 'Original' })
    await waitFor(() => expect(requests.at(-1)).toBe('?search=original'))
    rerender(main)
    const before = requests.length
    await act(async () => {
      await result.current.read.mutateAsync({ discussionId: 'thread-999', childId: id, cursor: { throughAgentMessageUuid: 'older' } })
      expect(result.current.summaries?.get('thread-999')?.unreadCount).toBe(2)
      await result.current.read.mutateAsync({ discussionId: 'thread-999', childId: id, cursor: { throughAgentMessageUuid: 'latest' } })
    })
    expect(requests.slice(before)).toEqual(['/thread-999/read', '/thread-999/read'])
    await waitFor(() => expect(result.current.summaries?.get('thread-999')?.unreadCount).toBe(1))
  } finally {
    unmount()
    client.clear()
  }
})

it('uses plain text for titles before truncating the original message', () => {
  expect(threadTitle('**Subject** · [Hello](https://example.test)')).toBe('Subject · Hello')
  expect(threadTitle('## **' + 'a'.repeat(140) + '**')).toBe('a'.repeat(120))
  expect(threadTitle('---')).toBe('Thread')
})

it('keeps the shared model stable while resolving fresh anchors on demand', async () => {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const { result } = renderHook(() => useSideChats('agent', 'main', 'viewer'), { wrapper })
  const initial = result.current
  await act(async () => {
    client.setQueryData(['messages', 'main', 'agent'], {
      messages: [{ type: 'assistant', id: 'source', content: { text: 'New text' }, createdAt: new Date() }],
    })
  })
  expect(initial.parentFor('source').content.text).toBe('New text')
  expect(result.current).toBe(initial)
  client.clear()
})
