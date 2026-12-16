// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { apiFetch } from '@renderer/lib/api'
import { sourceText, useSideChats, useSideChatPage } from './use-side-chats'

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
      content: { text: 'x'.repeat(125) + 'Original source' },
    })),
  })
  const requests: string[] = []
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const query = String(url).slice(root.length)
    requests.push(query)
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
      return { side, page: useSideChatPage(side, open, { childId, search }) }
    },
    { wrapper, initialProps: { session: '', open: false, childId: undefined as string | undefined, search: '' } },
  )
  try {
    expect(requests).toEqual([])
    const main = { session: 'main', open: false, childId: undefined, search: '' }
    rerender(main)
    await waitFor(() => expect(result.current.side.byId.size).toBe(1000))
    expect(requests).toEqual(['?projection=anchors'])
    expect(result.current.side.byId.get('child-999')?.replyCount).toBe(2)
    rerender({ ...main, open: true })
    await waitFor(() => expect(result.current.page.hasNextPage).toBe(true))
    expect(requests).toHaveLength(2)
    await act(async () => {
      await result.current.page.fetchNextPage()
    })
    await waitFor(() => expect(result.current.page.chats.map((row) => row.id)).toEqual(['a', 'b']))
    expect(requests.at(-1)).toBe('?cursor=a')
    rerender({ ...main, open: true, search: 'Original' })
    await waitFor(() => expect(requests.at(-1)).toBe('?search=original'))
    const matches = [...result.current.side.sources.keys()].filter((source) =>
      sourceText(result.current.side.parentFor(source)).toLowerCase().includes('original'),
    )
    expect(matches).toHaveLength(101)
    expect(matches.at(-1)).toBe(anchorMessageUuid)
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
