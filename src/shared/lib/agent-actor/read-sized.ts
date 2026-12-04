import { UploadTooLargeError } from '@shared/lib/utils/chunked-upload'
import { chunksOf } from './jsonl-files'
import type { ByteRange, FileOps, OpenFile } from './types'
import { WorkspaceFileError } from './workspace-path'

/**
 * A whole file's size and its bytes from one open file, the stream bounded
 * to that size: the byte count always matches what is streamed, even while
 * the file grows. With `range`, the stream is that inclusive slice, cut at
 * the size; `size` stays the whole file's. The open is released when the
 * stream ends or is cancelled.
 */
export async function readSized(opening: Promise<OpenFile>, range?: ByteRange): Promise<{ size: number; stream: ReadableStream<Uint8Array> }> {
  const file = await opening
  try {
    const size = await file.size()
    const start = range ? Math.max(0, range.start) : 0
    const end = range ? Math.min(range.end, size - 1) : size - 1
    if (size === 0 || start > end) {
      await file.close()
      return { size, stream: new ReadableStream({ start: (controller) => controller.close() }) }
    }
    return { size, stream: file.stream({ start, end }) }
  } catch (error) {
    await file.close().catch(() => {})
    throw error
  }
}

/**
 * A workspace file's bytes, read confined (a path or link that leaves the
 * workspace is refused), or null when it is missing. A file over `maxBytes`
 * is refused before any byte is read, so a file the destination cannot take
 * never costs the host its size in memory.
 */
export async function readWorkspaceFile(files: Pick<FileOps, 'readSized'>, path: string, maxBytes: number): Promise<Buffer | null> {
  const opened = await files.readSized(path, { confined: true }).catch((err: unknown) => {
    if (err instanceof WorkspaceFileError && err.code === 'not-found') return null
    throw err
  })
  if (!opened) return null
  if (opened.size > maxBytes) {
    await opened.stream.cancel()
    throw new UploadTooLargeError(opened.size, maxBytes)
  }
  // Filled in place: the size is known, so the bytes are held once, not as chunks and a copy.
  const bytes = Buffer.allocUnsafe(opened.size)
  let filled = 0
  for await (const chunk of chunksOf(opened.stream)) { bytes.set(chunk, filled); filled += chunk.length }
  return bytes.subarray(0, filled)
}
