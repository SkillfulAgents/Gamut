// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiMessage } from '@shared/lib/types/api'

// --- Mocks ---

const mockMessages: ApiMessage[] = []
const mockSubagentMessages: Record<string, ApiMessage[]> = {}

vi.mock('@renderer/hooks/use-messages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/hooks/use-messages')>()),
  useMessages: () => ({ data: mockMessages }),
}))

interface StreamedSubagent {
  parentToolId: string
  agentId: string | null
  streamingToolUse: { id: string; name: string; partialInput: string } | null
  lastToolName: string | null
}

// What the session stream holds now. A test replaces `activeSubagents` and
// re-renders, the way a stream event reaches the log.
const mockStream: { streamingToolUses: never[]; activeSubagents: StreamedSubagent[] } = {
  streamingToolUses: [],
  activeSubagents: [],
}

vi.mock('@renderer/hooks/use-message-stream', () => ({
  useMessageStream: () => mockStream,
}))

const mockApiFetch = vi.fn((url: string) => {
  // Extract subagent ID from URL: /api/agents/.../subagent/<id>/messages
  const match = url.match(/subagent\/([^/]+)\/messages/)
  const subId = match?.[1]
  const msgs = subId ? mockSubagentMessages[subId] ?? [] : []
  return Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ messages: msgs, nextCursor: null }),
  })
})

vi.mock('@renderer/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args as [string]),
}))

vi.mock('@shared/lib/tools/renderers', () => ({
  getToolRenderer: () => undefined,
}))

vi.mock('@renderer/lib/parse-tool-result', () => ({
  parseToolResult: () => ({ text: null }),
}))

vi.mock('@renderer/components/ui/scroll-area', () => ({
  ScrollArea: ({ children, className }: any) => <div className={className}>{children}</div>,
}))

vi.mock('lucide-react', () => ({
  Loader2: (props: any) => <span data-testid="icon-loader" {...props} />,
  ChevronRight: (props: any) => <span {...props} />,
  ChevronDown: (props: any) => <span {...props} />,
}))

// jsdom doesn't implement scrollIntoView
Element.prototype.scrollIntoView = vi.fn()

import { BrowserActivityLog } from './browser-activity-log'

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

function Wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

function makeBrowserToolMessage(id: string, toolCalls: Array<{ id: string; name: string }>): ApiMessage {
  return {
    id,
    type: 'assistant',
    content: { text: '' },
    toolCalls: toolCalls.map(tc => ({
      ...tc,
      input: {},
    })),
  } as unknown as ApiMessage
}

function makeSubagentMessage(id: string, subagentId: string): ApiMessage {
  return {
    id,
    type: 'assistant',
    content: { text: '' },
    toolCalls: [{
      id: `task-${id}`,
      name: 'Task',
      input: {},
      subagent: { agentId: subagentId, status: 'completed' },
    }],
  } as unknown as ApiMessage
}

/** A subagent whose progress in the stream names the tool it last called. */
function subagentCalling(agentId: string, toolName: string): StreamedSubagent {
  return { parentToolId: `task-${agentId}`, agentId, streamingToolUse: null, lastToolName: toolName }
}

/** A subagent whose tool input is being streamed. */
function subagentStreaming(agentId: string, toolName: string): StreamedSubagent {
  return {
    parentToolId: `task-${agentId}`,
    agentId,
    streamingToolUse: { id: `streaming-${agentId}`, name: toolName, partialInput: '' },
    lastToolName: null,
  }
}

function transcriptRequests(subagentId: string) {
  return mockApiFetch.mock.calls.filter(([url]) => url.includes(`subagent/${subagentId}/messages`))
}

describe('BrowserActivityLog', () => {
  beforeEach(() => {
    mockMessages.length = 0
    Object.keys(mockSubagentMessages).forEach(k => delete mockSubagentMessages[k])
    mockStream.activeSubagents = []
    mockApiFetch.mockClear()
    queryClient.clear()
  })

  it('shows empty state when no browser activity', () => {
    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    expect(screen.getByText('No browser activity yet')).toBeInTheDocument()
  })

  it('shows browser tool calls from main messages', () => {
    mockMessages.push(
      makeBrowserToolMessage('msg-1', [
        { id: 'tc-1', name: 'mcp__browser__click' },
        { id: 'tc-2', name: 'mcp__browser__fill' },
      ])
    )

    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    // Should render 2 tool call entries (click and fill)
    expect(screen.getAllByRole('button')).toHaveLength(2)
  })

  it('excludes non-browser tool calls', () => {
    mockMessages.push(
      makeBrowserToolMessage('msg-1', [
        { id: 'tc-1', name: 'mcp__browser__click' },
        { id: 'tc-2', name: 'some_other_tool' },
      ])
    )

    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })

  it('does not show text from assistant messages (actions only)', () => {
    mockMessages.push({
      id: 'msg-1',
      type: 'assistant',
      content: { text: 'I will click the button now' },
      toolCalls: [{ id: 'tc-1', name: 'mcp__browser__click', input: {} }],
    } as unknown as ApiMessage)

    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    expect(screen.queryByText('I will click the button now')).not.toBeInTheDocument()
  })

  it('deduplicates tool calls by ID', () => {
    // Same tool call ID appearing in main messages
    mockMessages.push(
      makeBrowserToolMessage('msg-1', [{ id: 'tc-1', name: 'mcp__browser__click' }]),
      makeBrowserToolMessage('msg-2', [{ id: 'tc-1', name: 'mcp__browser__click' }]),
    )

    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })

  it('does not read the transcripts of subagents that finished before the log opened', async () => {
    mockMessages.push(
      makeSubagentMessage('msg-1', 'sub-1'),
      makeSubagentMessage('msg-2', 'sub-2'),
      makeBrowserToolMessage('msg-3', [{ id: 'tc-1', name: 'mcp__browser__click' }]),
    )
    mockSubagentMessages['sub-1'] = [makeBrowserToolMessage('sub-msg-1', [{ id: 'tc-2', name: 'mcp__browser__fill' }])]

    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    await act(async () => {})

    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })

  it('reads the transcript of a subagent once the stream shows it calling a browser tool', async () => {
    mockSubagentMessages['sub-1'] = [
      makeBrowserToolMessage('sub-msg-1', [
        { id: 'tc-1', name: 'mcp__browser__open' },
        { id: 'tc-2', name: 'mcp__browser__click' },
      ]),
    ]
    const { rerender } = render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    await act(async () => {})
    expect(mockApiFetch).not.toHaveBeenCalled()

    mockStream.activeSubagents = [
      subagentCalling('sub-1', 'mcp__browser__click'),
      subagentCalling('sub-2', 'Bash'),
    ]
    rerender(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />)

    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(2))
    expect(transcriptRequests('sub-1')).toHaveLength(1)
    expect(transcriptRequests('sub-2')).toHaveLength(0)
  })

  it('reads the transcript of a subagent whose browser tool input is streaming', async () => {
    mockSubagentMessages['sub-1'] = [
      makeBrowserToolMessage('sub-msg-1', [{ id: 'tc-1', name: 'mcp__browser__open' }]),
    ]
    mockStream.activeSubagents = [subagentStreaming('sub-1', 'mcp__browser__click')]
    render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })

    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(1))
    expect(transcriptRequests('sub-1')).toHaveLength(1)
  })

  it('keeps the activity of a subagent after it leaves the stream', async () => {
    mockSubagentMessages['sub-1'] = [
      makeBrowserToolMessage('sub-msg-1', [{ id: 'tc-1', name: 'mcp__browser__click' }]),
    ]
    mockStream.activeSubagents = [subagentCalling('sub-1', 'mcp__browser__click')]
    const { rerender } = render(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />, { wrapper: Wrapper })
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(1))

    // The turn ended: the stream no longer lists the subagent.
    mockStream.activeSubagents = []
    rerender(<BrowserActivityLog sessionId="s1" agentSlug="agent-1" />)
    await act(async () => {})

    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(transcriptRequests('sub-1')).toHaveLength(1)
  })
})
