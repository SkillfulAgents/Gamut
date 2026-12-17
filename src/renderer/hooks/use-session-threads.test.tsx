// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { apiFetch } from '@renderer/lib/api'
import { useSendThreadReply, useMarkThreadRead, useThreadReplies, useThreadSummaryQuery } from './use-session-threads'

vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: true, user: { id: 'me' } }) }))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('prepends older pages and acknowledges only the visible cutoff without refetching the drawer', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const base = '/api/agents/agent/sessions/main/threads'
  const reply = (id: string) => ({ id, discussionId: 'discussion', text: id, createdAt: '2026-01-01', sender: null })
  const pageRequests: string[] = []
  const reads: string[] = []
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (url === base)
      return Response.json({
        threads: [
          {
            discussionId: 'discussion',
            anchorMessageUuid: 'source',
            replyCount: 3,
            unreadCount: reads.length ? 0 : 3,
            lastReplyId: 'third',
            lastReplyAt: '2026-01-01',
            lastReplyText: 'third',
            repliers: [],
          },
        ],
      })
    if (url === base + '/discussion/read' && init?.method === 'POST') {
      reads.push(String(init.body))
      return Response.json({ ok: true })
    }
    pageRequests.push(String(url))
    return Response.json(
      url === base + '/discussion'
        ? { replies: [reply('second'), reply('third')], before: 'second' }
        : { replies: [reply('first')], before: null },
    )
  })
  const { result } = renderHook(
    () => ({
      data: useThreadReplies('agent', 'main', 'discussion'),
      summary: useThreadSummaryQuery('agent', 'main').data?.get('discussion'),
      send: useSendThreadReply('agent', 'main'),
      read: useMarkThreadRead('agent', 'main'),
    }),
    { wrapper },
  )
  try {
    await waitFor(() => expect(result.current.summary?.unreadCount).toBe(3))
    expect(result.current.data.hasPreviousPage).toBe(true)
    await act(async () => {
      await result.current.data.fetchPreviousPage()
    })
    await waitFor(() => expect(result.current.data.data?.map((row) => row.id)).toEqual(['first', 'second', 'third']))
    expect(result.current.data.hasPreviousPage).toBe(false)
    const input = { requestId: crypto.randomUUID(), text: 'hello', anchorMessageUuid: crypto.randomUUID() }
    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ id: input.requestId, createdAt: new Date().toISOString() }))
    await act(async () => { await result.current.send.mutateAsync({ discussionId: 'sibling', ...input }) })
    expect(pageRequests).toHaveLength(2)
    await act(async () => {
      await result.current.read.mutateAsync({ discussionId: 'discussion', cursor: { throughReplyId: 'third' } })
    })
    await waitFor(() => expect(result.current.summary?.unreadCount).toBe(0))
    expect(reads).toEqual([JSON.stringify({ throughReplyId: 'third' })])
    expect(pageRequests).toEqual([base + '/discussion', base + '/discussion?before=second'])
  } finally {
    client.clear()
  }
})

it('posts an explicit invocation to the discussion ID with the original anchor and retry identity', async () => {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const input = {
    anchorMessageUuid: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    text: '@Scout hello',
    invokeAgent: true,
  }
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ id: input.requestId, createdAt: new Date().toISOString() }))
  const { result } = renderHook(() => useSendThreadReply('agent', 'main'), { wrapper })
  await act(async () => {
    await result.current.mutateAsync({ discussionId: 'sibling', ...input })
  })
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/agents/agent/sessions/main/threads/sibling/replies',
    expect.objectContaining({
      body: JSON.stringify(input),
    }),
  )
  client.clear()
})

it('restores author queue controls, then leaves a cancelled request in the discussion after reload', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const queuedUuid = crypto.randomUUID()
  const row = {
    id: crypto.randomUUID(),
    discussionId: 'discussion',
    text: 'Keep this message',
    createdAt: '2026-12-10',
    sender: null,
  }
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(
      Response.json({ replies: [{ ...row, queuedUuid, invocationStatus: 'delivered' }], before: null }),
    )
    .mockResolvedValueOnce(Response.json({ replies: [{ ...row, invocationStatus: 'cancelled' }], before: null }))
  const { result } = renderHook(() => useThreadReplies('agent', 'main', 'discussion'), { wrapper })
  await waitFor(() => expect(result.current.data?.[0]).toMatchObject({ queuedUuid }))
  await act(async () => {
    await result.current.refetch()
  })
  await waitFor(() => expect(result.current.data).toEqual([{ ...row, invocationStatus: 'cancelled' }]))
  client.clear()
})

it.each([400, 403, 404, 409, 500])('distinguishes a rejected reply from uncertain delivery for HTTP %d', async status => {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ error: 'Thread source mismatch' }, { status }))
  const { result } = renderHook(() => useSendThreadReply('agent', 'main'), { wrapper })
  await act(async () => {
    await expect(result.current.mutateAsync({
      discussionId: 'thread', anchorMessageUuid: crypto.randomUUID(), requestId: crypto.randomUUID(), text: 'Hello',
    })).rejects.toThrow(status === 500 ? /Could not confirm delivery/ : 'Thread source mismatch')
  })
  client.clear()
})
