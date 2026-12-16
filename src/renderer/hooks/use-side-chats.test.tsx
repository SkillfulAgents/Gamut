// @vitest-environment jsdom
import { threadTitle } from '@shared/lib/session-threads/thread-title'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { apiFetch } from '@renderer/lib/api'
import { hasThreadSource, useSideChats, useThreadPage } from './use-side-chats'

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
  const root = '/api/agents/agent/sessions/main/side-chats'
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
    if (init?.method === 'POST') expect(path).toBe(root + '/' + id + '/read')
    else if (query.includes('projection=anchors') || query.includes('childId=')) expect(path).toBe(root)
    else expect(path).toBe('/api/agents/agent/sessions/main/threads/page')
    requests.push(init?.method === 'POST' ? path.slice(root.length) : query)
    if (init?.method === 'POST') return Response.json({ success: true })
    if (query === '?projection=anchors') {
      return Response.json({
        chats: Array.from({ length: 1000 }, (_, i) => ({
          id: 'child-' + i,
          anchorMessageUuid: i < 100 ? 'source-' + i : anchorMessageUuid,
          replyCount: 2,
          unreadCount: 1,
          lastMessageUuid: 'latest',
        })),
      })
    }
    const params = new URLSearchParams(query)
    return Response.json({
      chats: [
        {
          id: params.get('childId') ?? (params.has('cursor') ? 'b' : 'a'),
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
    ({ session, open, childId, search }) => {
      const side = useSideChats('agent', session, 'viewer')
      return { side, page: useThreadPage(side, open, { childId, search }) }
    },
    { wrapper, initialProps: { session: '', open: false, childId: undefined as string | undefined, search: '' } },
  )
  try {
    expect(requests).toEqual([])
    const main = { session: 'main', open: false, childId: undefined, search: '' }
    rerender(main)
    await waitFor(() => expect(result.current.side.byId.size).toBe(1000))
    expect(requests).toEqual(['?projection=anchors'])
    expect(hasThreadSource(result.current.side.parentFor('unloaded'))).toBe(false)
    expect(result.current.side.byId.get('child-999')?.replyCount).toBe(2)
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
    rerender({ ...main, open: true, childId: id })
    await waitFor(() => expect(result.current.page.chats[0]?.id).toBe(id))
    const before = requests.length
    await act(async () => {
      await result.current.side.read(id, 'latest')
    })
    expect(requests.slice(before)).toEqual(['/' + id + '/read'])
    await waitFor(() => expect(result.current.page.chats[0].summary.unreadCount).toBe(0))
    await waitFor(() => expect(result.current.side.byId.get(id)?.unreadCount).toBe(0))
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
