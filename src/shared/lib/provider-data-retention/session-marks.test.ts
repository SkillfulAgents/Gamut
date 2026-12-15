import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockRecordProviderData = vi.fn(async (..._args: unknown[]) => {})
const mockCaptureException = vi.fn()
vi.mock('@shared/lib/agent-actor', () => ({
  agents: { require: async () => ({ sessions: { recordProviderData: (...args: unknown[]) => mockRecordProviderData(...args) } }) },
}))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: (...args: unknown[]) => mockCaptureException(...args) }))
vi.mock('@shared/lib/db', () => ({ db: {} }))

import { recordProviderDataRead } from './session-marks'

describe('recordProviderDataRead', () => {
  beforeEach(() => vi.clearAllMocks())

  it('notes a read of a toolkit with a rule on the session', async () => {
    await recordProviderDataRead('agent', 'session', 'youtube', 'yt-1')
    expect(mockRecordProviderData).toHaveBeenCalledExactlyOnceWith('session', 'youtube', 'yt-1')
  })

  it('does nothing for a toolkit without a rule (no index read at all)', async () => {
    await recordProviderDataRead('agent', 'session', 'gmail', 'g-1')
    expect(mockRecordProviderData).not.toHaveBeenCalled()
  })

  it('reports a failed write instead of failing the call it follows', async () => {
    mockRecordProviderData.mockRejectedValueOnce(new Error('index down'))
    await expect(recordProviderDataRead('agent', 'session', 'youtube', 'yt-1')).resolves.toBeUndefined()
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      tags: { service: 'provider-data-retention', op: 'record-read' },
    }))
  })
})
