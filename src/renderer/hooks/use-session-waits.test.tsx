// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolCall, createUserMessage } from '@renderer/test/factories'
import { INVOKE_AGENT_TOOL } from '@shared/lib/services/x-agent/invoked-session-schema'
import type { ApiSessionWait } from '@shared/lib/types/api'
import { useSessionWaits } from './use-session-waits'

vi.mock('./use-agents', async importOriginal => ({
  ...await importOriginal<typeof import('./use-agents')>(),
  useAgents: () => ({ data: [{ slug: 'analyst', name: 'Analyst' }] }),
}))
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQueries: () => [{ data: { isActive: true } }],
}))

it.each([undefined, 'invoke'])('labels an existing wait from its invocation, even after a later turn (%s)', toolUseId => {
  const messages = [
    createUserMessage(),
    createAssistantMessage({ toolCalls: [createToolCall({
      id: 'invoke', name: INVOKE_AGENT_TOOL, input: { slug: 'analyst', prompt: 'Inspect' },
      result: toolUseId ? undefined : 'session_id: child\nstatus: running',
    })] }),
    createUserMessage(),
    createAssistantMessage({ toolCalls: [createToolCall({
      id: 'follow-up', name: INVOKE_AGENT_TOOL, input: { slug: 'analyst', session_id: 'child', prompt: 'Inspect again' }, result: undefined,
    })] }),
  ]
  const openedAt = '2026-01-01T01:00:02Z'
  const session = { waits: [{
    id: 'w1', kind: 'agent-session', title: 'analyst', waitingFor: 'analyst', openedAt, stopEndsWork: false, toolUseId, session: { agentSlug: 'analyst', sessionId: 'child' },
  }] }
  const view = renderHook(() => useSessionWaits(messages, 'caller', session))
  const expected = [{
    name: 'Analyst', waitingFor: 'Analyst', detail: 'Inspect', state: 'working', stopEndsWork: false,
    opens: { utility: 'invoked-agents', target: { slug: 'analyst', sessionId: 'child' } }, wait: { id: 'w1', openedAt },
  }]
  expect(view.result.current).toMatchObject(expected)

  // A server from before `waits` lists the same wait its own way.
  const older = { waitingOn: [{ agentSlug: 'analyst', sessionId: 'child', waitId: 'w1', openedAt, toolUseId }] }
  expect(renderHook(() => useSessionWaits(messages, 'caller', older)).result.current).toMatchObject(expected)
})

it('lists every other kind from what the server says of it, a kind it does not know included', () => {
  const waits: ApiSessionWait[] = [
    { id: 'script_1', kind: 'host-script', title: 'Script on your machine', waitingFor: 'a script on your machine', detail: 'a scan of the disk', openedAt: '2026-01-01T00:00:00Z', stopEndsWork: true },
    { id: 'n1', kind: 'some-later-kind', title: 'Build 42', waitingFor: 'build 42', openedAt: '2026-01-01T00:00:00Z', stopEndsWork: false },
  ]
  const { result } = renderHook(() => useSessionWaits([], 'caller', { waits, waitingOn: [] }))
  expect(result.current).toEqual([
    {
      key: 'script_1', name: 'Script on your machine', waitingFor: 'a script on your machine', detail: 'a scan of the disk', state: 'working', stopEndsWork: true,
      opens: { utility: 'background', target: 'script_1' }, wait: { id: 'script_1', openedAt: '2026-01-01T00:00:00Z' },
    },
    { key: 'n1', name: 'Build 42', waitingFor: 'build 42', detail: '', state: 'working', stopEndsWork: false, wait: { id: 'n1', openedAt: '2026-01-01T00:00:00Z' } },
  ])
})
