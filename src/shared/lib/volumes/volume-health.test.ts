import { afterEach, describe, expect, it, vi } from 'vitest'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { volumeProblem } from './volume-health'
import { GithubAppNotInstalledError } from './github-drive-token'
import { instantiateVolume } from './volume-factory'

const noteDriveHealth = vi.fn()
vi.mock('@shared/lib/agent-actor/registry', () => ({
  noteAgentDriveHealth: (...args: unknown[]) => noteDriveHealth(...args),
}))
vi.mock('@shared/lib/notifications/global-feed', () => ({ globalFeed: { publish: vi.fn() } }))
vi.mock('./volume-factory', async importOriginal => {
  const actual = await importOriginal<typeof import('./volume-factory')>()
  return { ...actual, instantiateVolume: vi.fn(actual.instantiateVolume) }
})

const mount = { id: 'mount-1', volumeId: 'drive-1', name: 'notes', type: 'local' as const, config: { path: '/nowhere' } }

afterEach(() => vi.clearAllMocks())

describe('volumeProblem', () => {
  it('tells the agent a read made as it, and refreshes the agent when its missing drives changed', async () => {
    noteDriveHealth.mockResolvedValue(true)
    const reason = await volumeProblem(mount, 'agent-a')
    await vi.waitFor(() => expect(globalFeed.publish).toHaveBeenCalledWith({ type: 'agent_updated', agentSlug: 'agent-a' }))
    expect(noteDriveHealth).toHaveBeenCalledExactlyOnceWith('agent-a', 'drive-1', reason)
  })

  it("names a GitHub drive whose repository lacks Gamut's app, apart from one it cannot read", async () => {
    vi.mocked(instantiateVolume).mockReturnValueOnce({ health: async () => { throw new GithubAppNotInstalledError('Install the Gamut app on acme/notes') } } as never)
    expect(await volumeProblem(mount)).toBe('github app not installed')
  })

  it('refreshes no window when the read changed nothing for the agent', async () => {
    noteDriveHealth.mockResolvedValue(false)
    const reason = await volumeProblem(mount, 'agent-a')
    await vi.waitFor(() => expect(noteDriveHealth).toHaveBeenCalledWith('agent-a', 'drive-1', reason))
    expect(globalFeed.publish).not.toHaveBeenCalled()
  })
})
