import { beforeEach, expect, it, vi } from 'vitest'

const deps = vi.hoisted(() => ({ validateProxyTokenWithOwner: vi.fn(), resolveVolume: vi.fn(), uploadInterrupted: vi.fn() }))
vi.mock('@shared/lib/proxy/token-store', () => deps)
vi.mock('@shared/lib/services/mount-service', () => deps)
vi.mock('@shared/lib/volumes/guarded-upload', () => deps)
import { noteInterruptedUpload } from './interrupted-upload'

const put = (path: string, token = 'good') => new Request(`http://host${path}`, { method: 'PUT', body: 'x', headers: { Authorization: `Bearer ${token}` } })
beforeEach(() => {
  vi.clearAllMocks()
  deps.validateProxyTokenWithOwner.mockImplementation(async (token: string) => token === 'good' ? { agentSlug: 'writer', ownerUserId: null } : null)
  deps.resolveVolume.mockImplementation(async (_slug: string, id: string) => id === 'mount' ? { ops: { uploadKey: (path: string) => `mount:${path}` } } : null)
})

it("names the file to the agent's guard by the mount's own key", async () => {
  await noteInterruptedUpload(put('/api/volumes/mount/docs/a%20b.txt'))
  expect(deps.resolveVolume).toHaveBeenCalledWith('writer', 'mount')
  expect(deps.uploadInterrupted).toHaveBeenCalledExactlyOnceWith('writer', 'mount:docs/a b.txt')
})

it('tells nothing for a bad token or a mount that is not the agent’s', async () => {
  await noteInterruptedUpload(put('/api/volumes/mount/a', 'bad'))
  await noteInterruptedUpload(put('/api/volumes/other/a'))
  expect(deps.uploadInterrupted).not.toHaveBeenCalled()
})
