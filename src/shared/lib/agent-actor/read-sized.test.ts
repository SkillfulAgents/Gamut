import { describe, expect, it, vi } from 'vitest'
import { UploadTooLargeError } from '@shared/lib/utils/chunked-upload'
import { readWorkspaceFile } from './read-sized'

const readSized = vi.fn()
const files = { readSized }

/** A file of `size` bytes whose stream records whether any byte was pulled and whether it was cancelled. */
function sizedFile(size: number) {
  const seen = { pulled: false, cancelled: false }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { seen.pulled = true; controller.enqueue(new Uint8Array(size)); controller.close() },
    cancel() { seen.cancelled = true },
  }, { highWaterMark: 0 })
  return { file: { size, stream }, seen }
}

describe('readWorkspaceFile', () => {
  it('refuses a file over the limit without reading a byte of it', async () => {
    const { file, seen } = sizedFile(205_155_706)
    readSized.mockResolvedValue(file)

    const read = readWorkspaceFile(files, '/workspace/big.zip', 50 * 1024 * 1024)

    await expect(read).rejects.toBeInstanceOf(UploadTooLargeError)
    expect(seen).toEqual({ pulled: false, cancelled: true })
    expect(readSized).toHaveBeenCalledWith('/workspace/big.zip', { confined: true })
  })

  it('fills the file from several chunks in order', async () => {
    const chunks = [Buffer.from('hello '), Buffer.from('world')]
    readSized.mockResolvedValue({ size: 11, stream: new ReadableStream({ start(c) { chunks.forEach((b) => c.enqueue(b)); c.close() } }) })

    expect((await readWorkspaceFile(files, '/workspace/a.txt', 11))?.toString()).toBe('hello world')
  })
})
