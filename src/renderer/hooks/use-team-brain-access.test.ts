// @vitest-environment jsdom

import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

// Writer has the drive; taking it off takes as long as the agent's container needs.
const { removing, adding, drive, agent, container, toastError } = vi.hoisted(() => ({
  removing: { done: () => {}, calls: 0 }, adding: vi.fn(), drive: { canManage: true },
  // Whether a container already holds the agent's drive list from before the change, and whether a turn is running.
  agent: { stale: false, hasActiveSessions: false, hasSessionsAwaitingInput: false },
  // The agent's start runs until `started`; the order of start and stop is recorded. `turnDuringStart` begins a turn meanwhile.
  container: { calls: [] as string[], started: () => {}, stopFails: false, turnDuringStart: null as null | 'hasActiveSessions' | 'hasSessionsAwaitingInput' },
  toastError: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { error: toastError } }))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ isAuthMode: true, isAdmin: true, rolesReady: true, canUseAgent: (slug: string) => slug !== 'view-only' }),
}))
vi.mock('@renderer/hooks/use-mounts', () => ({
  useAddMount: () => ({ mutateAsync: adding }),
  useRemoveMount: () => ({
    mutateAsync: () => {
      removing.calls++
      return new Promise<void>((resolve) => { removing.done = resolve })
    },
  }),
}))
vi.mock('@renderer/hooks/use-volume-definitions', () => ({
  useVolumeAgents: () => ({ data: { attachments: [{ agentSlug: 'writer', mountId: 'm1' }] } }),
  useVolumeDefinitions: () => ({ data: [{ id: 'vol', visibility: 'public', canManage: drive.canManage, globalAccess: null }] }),
  useSaveVolumeDefinition: () => ({ mutateAsync: vi.fn(async () => {}) }),
}))
vi.mock('@renderer/lib/api', () => ({
  apiJson: vi.fn(async (url: string) => ({ slug: url.split('/').pop(), ...agent })),
  apiFetch: vi.fn(async (url: string) => {
    const lifecycle = /^\/api\/agents\/([^/]+)\/(start|stop)$/.exec(url)
    if (!lifecycle) return new Response(null, { status: 204 })
    const [, slug, action] = lifecycle
    container.calls.push(`${action} ${slug}`)
    if (action === 'start') {
      await new Promise<void>((resolve) => { container.started = resolve })
      if (container.turnDuringStart) agent[container.turnDuringStart] = true
    }
    return new Response(null, { status: action === 'stop' && container.stopFails ? 500 : 200 })
  }),
}))

import { apiFetch } from '@renderer/lib/api'

import { useAgentTeamBrainAccess, useTeamBrainAccess } from './use-team-brain-access'

describe('useTeamBrainAccess', () => {
  it('explains why a viewer cannot link the new agent to Team Brain', () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    for (const slug of ['writer', 'view-only']) {
      client.setQueryData(['x-agent-policies', slug], { policies: [] })
    }
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useAgentTeamBrainAccess('writer', 'view-only', 'vol'), { wrapper })
    expect(result.current).toMatchObject({
      ready: true, partial: true, checked: false, reason: 'You need permission to use Team Brain to change this setting.',
    })
  })

  it('shows a switch where it is going at once, and holds it until the change lands', async () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useTeamBrainAccess('brain', 'vol'), { wrapper })
    act(() => result.current.toggle('writer', false))
    expect(result.current.isOn('writer')).toBe(false)
    expect(result.current.isChanging('writer')).toBe(true)
    // A second press while it is under way does nothing.
    act(() => result.current.toggle('writer', true))
    expect(adding).not.toHaveBeenCalled()
    expect(removing.calls).toBe(1)
    await act(async () => removing.done())
    await waitFor(() => expect(result.current.isChanging('writer')).toBe(false))
  })

  it('goes to every agent only for someone who manages the drive', () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    expect(renderHook(() => useTeamBrainAccess('brain', 'vol'), { wrapper }).result.current.canGoGlobal).toBe(true)
    drive.canManage = false
    expect(renderHook(() => useTeamBrainAccess('brain', 'vol'), { wrapper }).result.current.canGoGlobal).toBe(false)
    drive.canManage = true
  })

  it('links an agent both ways, so Team Brain reads exactly the agents that use it', async () => {
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useTeamBrainAccess('brain', 'vol'), { wrapper })
    const calls = () => vi.mocked(apiFetch).mock.calls.map(([url, init]) => `${init?.method} ${url}${init?.method === 'PATCH' ? ` ${init.body}` : ''}`)
    vi.mocked(apiFetch).mockClear()
    act(() => result.current.toggle('sales', true))
    await waitFor(() => expect(result.current.isChanging('sales')).toBe(false))
    expect(calls()).toEqual(['PUT /api/agents/sales/x-agent-policies/invoke/brain', 'PUT /api/agents/brain/x-agent-policies/read/sales'])

    vi.mocked(apiFetch).mockClear()
    act(() => result.current.setEveryAgent(false, ['writer', 'sales']))
    await waitFor(() => expect(calls()).toHaveLength(3))
    expect(calls()).toEqual(expect.arrayContaining([
      'PATCH /api/agents/brain/x-agent-policies {"operation":"read","targetSlug":null,"decision":"default"}', 'DELETE /api/agents/sales/x-agent-policies/invoke/brain', 'DELETE /api/agents/brain/x-agent-policies/read/sales',
    ]))
  })
})

describe('Team Brain given while the agent is warming up', () => {
  const wrapper = () => {
    // The link step refreshes the policy reads, which fail on this mock: no retries to wait out.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    for (const slug of ['sales', 'brain']) client.setQueryData(['x-agent-policies', slug], { policies: [] })
    return function Wrapper({ children }: { children: ReactNode }) { return createElement(QueryClientProvider, { client }, children) }
  }
  /** The add-ons step's switch for the new agent `sales`, through the same hook it calls. */
  const renderWizard = () => renderHook(() => useAgentTeamBrainAccess('sales', 'brain', 'vol', { stopStaleStart: true }), { wrapper: wrapper() }).result
  const render = (options?: { stopStaleStart?: boolean }) => renderHook(() => useTeamBrainAccess('brain', 'vol', options), { wrapper: wrapper() }).result
  const reset = (stale: boolean) => {
    Object.assign(agent, { stale, hasActiveSessions: false, hasSessionsAwaitingInput: false })
    Object.assign(container, { calls: [], stopFails: false, turnDuringStart: null })
    toastError.mockClear()
  }

  it('lets the warm start finish, then stops it, so the first message starts the agent with the drive', async () => {
    reset(true)
    const result = renderWizard()
    act(() => result.current.toggle(true))
    await waitFor(() => expect(container.calls).toEqual(['start sales']))
    // The switch stays busy, and Create with it, until the stop lands.
    expect(result.current.changing).toBe(true)
    await act(async () => container.started())
    await waitFor(() => expect(result.current.changing).toBe(false))
    expect(container.calls).toEqual(['start sales', 'stop sales'])
  })

  it('does nothing unless the wizard opted in and a container holds the old drive list', async () => {
    for (const [stale, options] of [[false, { stopStaleStart: true }], [true, undefined]] as const) {
      reset(stale)
      const result = render(options)
      act(() => result.current.toggle('sales', true))
      await waitFor(() => expect(result.current.isChanging('sales')).toBe(false))
      expect(container.calls).toEqual([])
    }
  })

  it('does not end a turn that began during the wait or one waiting on the person, and says to restart when it cannot stop', async () => {
    for (const blocker of ['hasActiveSessions', 'hasSessionsAwaitingInput', 'stopFails'] as const) {
      reset(true)
      if (blocker === 'stopFails') container.stopFails = true
      else container.turnDuringStart = blocker
      const result = render({ stopStaleStart: true })
      act(() => result.current.toggle('sales', true))
      await waitFor(() => expect(container.calls).toHaveLength(1))
      await act(async () => container.started())
      await waitFor(() => expect(result.current.isChanging('sales')).toBe(false))
      expect(container.calls).toEqual(blocker === 'stopFails' ? ['start sales', 'stop sales'] : ['start sales'])
      expect(toastError).toHaveBeenCalledTimes(1)
      expect(toastError).toHaveBeenCalledWith('Team Brain is on. Restart the agent to load it.')
    }
  })
})
