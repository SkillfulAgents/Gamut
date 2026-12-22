// @vitest-environment jsdom

import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { _resetApiTargetForTest, setActiveTarget } from '@renderer/lib/api-target'
import { offersCloudTeamBrain, useCloudTeamBrain, useCloudBrainConnection } from './use-cloud-team-brain'

const env = vi.hoisted(() => ({ online: true, connected: true, memberId: 'first' }))
vi.mock('@renderer/context/connectivity-context', () => ({ useIsOnline: () => env.online }))
vi.mock('./use-platform-auth', () => ({ usePlatformAuthStatus: () => ({ data: env }) }))

const discover = vi.fn()
const read = vi.fn()
let client: QueryClient
function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client }, children)
}

beforeEach(() => {
  client = new QueryClient()
  env.online = env.connected = true
  env.memberId = 'first'
  vi.stubGlobal('electronAPI', { cloudTeamBrain: { discover, read } })
})
afterEach(() => {
  client.clear()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('desktop Team Brain', () => {
  it('does not offer the desktop flow in web or in a remote window', () => {
    expect(offersCloudTeamBrain()).toBe(true)
    _resetApiTargetForTest()
    setActiveTarget('cloud', null)
    expect(offersCloudTeamBrain()).toBe(false)
    _resetApiTargetForTest()
    setActiveTarget('local', null)
    vi.stubGlobal('electronAPI', undefined)
    expect(offersCloudTeamBrain()).toBe(false)
  })

  it('checks only during setup, while signed in and online, and retries a failed lookup', async () => {
    discover.mockRejectedValueOnce(new Error('network')).mockResolvedValue({ state: 'no-brain' })
    const { result, rerender } = renderHook((enabled) => useCloudTeamBrain(enabled), { initialProps: false, wrapper })
    env.connected = false
    rerender(true)
    expect(result.current.state).toBe('signed-out')
    env.connected = true
    env.online = false
    rerender(true)
    expect(result.current.state).toBe('unreachable')
    expect(discover).not.toHaveBeenCalled()
    env.online = true
    rerender(true)
    await waitFor(() => expect(result.current.state).toBe('unreachable'))
    result.current.checkAgain()
    await waitFor(() => expect(result.current.state).toBe('no-brain'))
    expect(discover).toHaveBeenCalledTimes(2)
  })

  it('does not present the previous member’s drive after switching accounts or signing out', async () => {
    read.mockResolvedValueOnce({ id: 'first-drive' }).mockResolvedValue(null)
    const { result, rerender } = renderHook(() => useCloudBrainConnection(), { wrapper })
    await waitFor(() => expect(result.current.data?.id).toBe('first-drive'))
    env.memberId = 'second'
    rerender()
    expect(result.current.data).toBeFalsy()
    await waitFor(() => expect(result.current.data).toBeNull())
    env.connected = false
    rerender()
    expect(result.current.data).toBeNull()
    expect(discover).not.toHaveBeenCalled()
  })
})
