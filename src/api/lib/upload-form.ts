/**
 * An upload request's multipart form, read as it arrives. `request.formData()`
 * holds the whole body in memory, and a chunk is then copied out of it: about
 * 220MB for one 50MB chunk. Here a chunk goes to its reader piece by piece.
 *
 * That needs the chunk's size before its bytes, so a chunk is streamed only when
 * the `chunkSize` field comes before it. Any other chunk, and the `file` part,
 * is held in memory as before.
 */
import busboy from 'busboy'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import type { ReadableStream as NodeReadableStream } from 'stream/web'
import type { UploadChunkBytes } from '@shared/lib/utils/chunked-upload'

export interface UploadForm {
  /** The text fields. Beside a streamed chunk: the ones that came before it. */
  fields: FormData
  /** The `file` part, whole. */
  file: File | null
  /** The `chunk` part. */
  chunk: UploadChunkBytes | null
  /**
   * Reads the request to its end, past a chunk nobody read. Await it before
   * answering: a client still sending its body may never see the answer.
   */
  end(): Promise<void>
}

function declaredChunkSize(fields: FormData): number | null {
  const value = fields.get('chunkSize')
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null
}

/**
 * The part as a web stream. A cancel reads the part through instead of
 * destroying it: busboy waits on a destroyed part forever, and the rest of the
 * request would never be read.
 */
function streamPart(part: Readable): ReadableStream<Uint8Array> {
  let onData: (bytes: Buffer) => void
  let onEnd: () => void
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (bytes) => {
        controller.enqueue(bytes)
        if ((controller.desiredSize ?? 0) <= 0) part.pause()
      }
      onEnd = () => controller.close()
      part.on('data', onData)
      part.once('end', onEnd)
      part.once('error', (error) => controller.error(error))
      part.pause()
    },
    pull() {
      part.resume()
    },
    cancel() {
      part.off('data', onData)
      part.off('end', onEnd)
      part.resume()
    },
  })
}

/** A file name as `formData()` reads it: a browser escapes these three in the part's header, and busboy leaves them. */
function sentFileName(name: string): string {
  return name.replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/%22/g, '"')
}

/** The part's bytes once it ends. An error reaches the caller through the pipeline. */
function collectPart(part: Readable, done: (bytes: Blob) => void): void {
  const pieces: Buffer[] = []
  part.on('data', (bytes: Buffer) => pieces.push(bytes))
  part.once('end', () => done(new Blob(pieces as BlobPart[])))
  part.once('error', () => undefined)
}

/**
 * Resolves when the form has been read, or as soon as a chunk that can be
 * streamed begins: the request is then read on as that chunk is.
 */
export async function readUploadForm(request: Request): Promise<UploadForm> {
  if (!request.body) throw new TypeError('The upload request has no body')
  // As `formData()` reads them: file names in UTF-8, and whole.
  const parser = busboy({
    headers: { 'content-type': request.headers.get('content-type') ?? undefined },
    defParamCharset: 'utf8',
    preservePath: true,
  })
  const parsed = pipeline(Readable.fromWeb(request.body as NodeReadableStream), parser)
  const form: UploadForm = {
    fields: new FormData(),
    file: null,
    chunk: null,
    async end() {
      if (form.chunk && !form.chunk.stream.locked) await form.chunk.stream.cancel()
      await parsed.catch(() => undefined)
    },
  }
  let streamBegan!: () => void
  const streaming = new Promise<void>((resolve) => { streamBegan = resolve })
  // The first part of each name counts, as with `formData.get()`.
  const taken = new Set<string>()
  parser.on('field', (name, value) => form.fields.append(name, value))
  parser.on('file', (name, part, info) => {
    if ((name !== 'chunk' && name !== 'file') || taken.has(name)) {
      part.resume()
      return
    }
    taken.add(name)
    const size = name === 'chunk' ? declaredChunkSize(form.fields) : null
    if (size !== null) {
      form.chunk = { size, stream: streamPart(part) }
      streamBegan()
      return
    }
    collectPart(part, (bytes) => {
      if (name === 'chunk') form.chunk = { size: bytes.size, stream: bytes.stream() as ReadableStream<Uint8Array> }
      else form.file = new File([bytes], sentFileName(info.filename ?? ''), { type: info.mimeType })
    })
  })
  await Promise.race([streaming, parsed])
  return form
}
