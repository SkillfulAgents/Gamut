// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createAppQueryClient } from '@renderer/lib/query-client'
import { useMessageStream } from './use-message-stream'
import { useCreateThread, useSessionThreads } from './use-session-threads'

const mockToastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: mockToastError } }))
vi.mock('@renderer/lib/error-reporting', async (importOriginal) => ({
  ...await importOriginal<typeof import('@renderer/lib/error-reporting')>(),
  captureRendererException: vi.fn(),
}))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))

class MockEventSource {
  static instances: MockEventSource[] = []
  static OPEN = 1
  static CLOSED = 2
  readyState = MockEventSource.OPEN
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onopen: (() => void) | null = null
  constructor(public url: string) { MockEventSource.instances.push(this) }
  close() { this.readyState = MockEventSource.CLOSED }
}

const thread = {
  id: 'child-1', anchorMessageUuid: 'anchor-1', name: 'About the invoice',
  createdAt: '2026-12-17T10:00:00.000Z', lastActivityAt: '2026-12-17T10:05:00.000Z',
  isActive: false, isAwaitingInput: false, hasUnread: true,
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
beforeEach(() => {
  MockEventSource.instances = []
  vi.stubGlobal('EventSource', MockEventSource)
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  mockToastError.mockReset()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useSessionThreads', () => {
  it('reads the parent session\'s threads', async () => {
    fetchMock.mockImplementation(async () => json({ threads: [thread] }))
    const { result } = renderHook(() => useSessionThreads('agent-1', 'parent-1'), { wrapper: wrapperFor(new QueryClient()) })
    await waitFor(() => expect(result.current.data).toEqual([thread]))
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-1/sessions/parent-1/threads', expect.anything())
  })

  it('reads nothing before the session exists', () => {
    renderHook(() => useSessionThreads('agent-1', null), { wrapper: wrapperFor(new QueryClient()) })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a list that is not the contract', async () => {
    fetchMock.mockImplementation(async () => json({ threads: [{ id: 'child-1' }] }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { result } = renderHook(() => useSessionThreads('agent-1', 'parent-1'), { wrapper: wrapperFor(client) })
    await waitFor(() => expect(result.current.isError).toBe(true))
  })

  it('refetches when the parent\'s stream says threads_updated', async () => {
    let threads = [thread]
    const threadReads = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/sessions/parent-1/threads')).length
    fetchMock.mockImplementation(async (url) => (url.endsWith('/threads') ? json({ threads }) : json({})))
    const { result, unmount } = renderHook(() => {
      useMessageStream('parent-1', 'agent-1', ['isActive'])
      return useSessionThreads('agent-1', 'parent-1')
    }, { wrapper: wrapperFor(new QueryClient()) })
    await waitFor(() => expect(result.current.data).toHaveLength(1))
    expect(threadReads()).toBe(1)

    threads = [{ ...thread, id: 'child-2' }, thread]
    act(() => MockEventSource.instances[0].onmessage?.({ data: JSON.stringify({ type: 'threads_updated' }) }))

    await waitFor(() => expect(result.current.data?.map((entry) => entry.id)).toEqual(['child-2', 'child-1']))
    expect(threadReads()).toBe(2)
    unmount()
  })
})

describe('useCreateThread', () => {
  it('creates the thread on the anchor message', async () => {
    fetchMock.mockImplementation(async () => json({ id: 'child-1', anchorMessageUuid: 'anchor-1', name: null }, 201))
    const { result } = renderHook(() => useCreateThread(), { wrapper: wrapperFor(new QueryClient()) })
    await expect(result.current.mutateAsync({ agentSlug: 'agent-1', parentSessionId: 'parent-1', anchorMessageUuid: 'anchor-1' }))
      .resolves.toEqual({ id: 'child-1', anchorMessageUuid: 'anchor-1', name: null })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/agents/agent-1/sessions/parent-1/threads')
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ anchorMessageUuid: 'anchor-1' }) })
  })

  it('shows the person the server\'s reason for a refusal', async () => {
    fetchMock.mockImplementation(async () => json({ error: 'Restart the agent to enable threads' }, 409))
    const { result } = renderHook(() => useCreateThread(), { wrapper: wrapperFor(createAppQueryClient()) })
    await expect(result.current.mutateAsync({ agentSlug: 'agent-1', parentSessionId: 'parent-1', anchorMessageUuid: 'anchor-1' }))
      .rejects.toThrow('Restart the agent to enable threads')
    expect(mockToastError).toHaveBeenCalledWith('Restart the agent to enable threads')
  })
})
