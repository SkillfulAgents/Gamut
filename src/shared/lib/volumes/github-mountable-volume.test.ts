import fs from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeRecoveryCopy } from './github-mountable-volume'

describe('removeRecoveryCopy', () => {
  afterEach(() => vi.restoreAllMocks())

  it('treats a missing folder as removed when fs.rm throws ENOENT', async () => {
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('no such file or directory'), { code: 'ENOENT' }))
    await expect(removeRecoveryCopy('drive-1')).resolves.toBeUndefined()
  })
})
