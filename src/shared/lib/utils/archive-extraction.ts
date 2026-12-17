import { extract, type ExtractOptions } from 'tar'

type ArchiveOptions = Pick<ExtractOptions, 'cwd' | 'filter' | 'strip'>

export async function extractTarToEnd(input: AsyncIterator<Uint8Array>, options: ArchiveOptions): Promise<void> {
  // Tar can finish at its end marker. Keep the iterator open so reading through
  // the end of the compressed stream can still report an invalid trailer.
  const archive = { [Symbol.asyncIterator]: () => ({ next: () => input.next() }) }
  await extract({ ...options, input: archive, strict: true })
  while (!(await input.next()).done) {
    // Discard the remaining decoded padding.
  }
}

type GzipInput = ArrayBuffer | ReadableStream<Uint8Array<ArrayBuffer>>

export function extractGzipTar(input: GzipInput, options: ArchiveOptions): Promise<void> {
  return gunzipTo(input, chunks => extractTarToEnd(chunks, options))
}

/** Runs `take` over the decompressed bytes, which it must read to their end. */
export async function gunzipTo(input: GzipInput, take: (chunks: AsyncIterator<Uint8Array>) => Promise<void>): Promise<void> {
  const source = input instanceof ArrayBuffer ? new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(new Uint8Array(input))
      controller.close()
    },
  }) : input

  let compressedBytes = 0
  let decodedBytes = 0
  const countCompressedBytes = new TransformStream<Uint8Array<ArrayBuffer>, BufferSource>({
    transform(chunk, controller) {
      compressedBytes += chunk.byteLength
      controller.enqueue(chunk)
    },
  })
  const reader = source.pipeThrough(countCompressedBytes).pipeThrough(new DecompressionStream('gzip')).getReader()
  try {
    await take({
      async next() {
        const result = await reader.read()
        if (result.done) return { done: true, value: undefined }
        decodedBytes += result.value.byteLength
        // Preserve tar's default decompression limit when decoding outside tar.
        if (decodedBytes > compressedBytes * 1000) throw new Error('Maximum gzip decompression ratio exceeded.')
        return { done: false, value: result.value }
      },
    })
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
