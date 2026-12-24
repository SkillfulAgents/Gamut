import fs from 'fs'
import { PassThrough, Readable, Transform, pipeline } from 'stream'
import type { ReadableStream as NodeReadableStream } from 'stream/web'
import yauzl from 'yauzl'
import yazl from 'yazl'

// ============================================================================
// Types
// ============================================================================

export interface ZipEntryMeta {
  fileName: string
  uncompressedSize: number
  compressedSize: number
  isDirectory: boolean
  /** The entry's permission bits, when the zip was made on a system that records them. */
  mode?: number
}

export interface ZipReader {
  readonly entries: ZipEntryMeta[]
  readEntry(fileName: string, maxBytes?: number): Promise<Buffer>
  /**
   * An entry's bytes as a stream, so a large entry is never held whole in
   * memory. With `maxBytes`, the stream fails with a ZipExtractionSizeError
   * once more than that has come through.
   */
  openEntryStream(fileName: string, maxBytes?: number): Promise<Readable>
  extractEntry(fileName: string, destPath: string, maxBytes?: number): Promise<number>
  close(): void
}

// ============================================================================
// Errors
// ============================================================================

export class ZipExtractionSizeError extends Error {
  constructor(
    public readonly limit: number,
    public readonly actual: number,
  ) {
    super(`Extracted size (${actual} bytes) exceeds limit (${limit} bytes)`)
    this.name = 'ZipExtractionSizeError'
  }
}

// ============================================================================
// Reading (yauzl)
// ============================================================================

const ZIP_OPEN_OPTIONS = { lazyEntries: true, decodeStrings: true, validateEntrySizes: true } as const

type ZipOpenCallback = (err: Error | null, zipFile?: yauzl.ZipFile) => void

export async function openZipFromBuffer(buffer: Buffer): Promise<ZipReader> {
  return openZipReader((callback) => yauzl.fromBuffer(buffer, ZIP_OPEN_OPTIONS, callback))
}

/**
 * Open a ZIP directly from disk. Unlike openZipFromBuffer, the file's bytes
 * are read on demand instead of being pinned in memory for the lifetime of
 * the reader — prefer this whenever the ZIP already exists as a file.
 * autoClose is disabled so the fd lives until close() is called, matching
 * the reader's explicit-close contract.
 */
export async function openZipFromFile(filePath: string): Promise<ZipReader> {
  return openZipReader((callback) => yauzl.open(filePath, { ...ZIP_OPEN_OPTIONS, autoClose: false }, callback))
}

/** Bytes read by range, such as an upload kept in pieces in a store. */
export interface RangedBytes {
  readonly size: number
  /** Bytes `start` (inclusive) to `end` (exclusive). */
  readRange(start: number, end: number): ReadableStream<Uint8Array>
}

/**
 * A read this small or smaller is a header read, and fetches at least this
 * much. yauzl reads a ZIP's headers a few dozen bytes at a time; one fetch this
 * size also serves the headers and entries after it, so a ZIP of many files
 * costs few range reads (a Worker may make at most 10,000 subrequests per request).
 */
const HEADER_READ_AHEAD = 1024 * 1024

/** yauzl's reader over `RangedBytes`. It keeps only the bytes of its last header read. */
class RangedBytesReader extends yauzl.RandomAccessReader {
  private window: { start: number; bytes: Buffer } | null = null

  constructor(private readonly source: RangedBytes) {
    super()
  }

  override _readStreamForRange(start: number, end: number): Readable {
    if (end - start > HEADER_READ_AHEAD && !this.held(start, end)) {
      return Readable.fromWeb(this.readWithin(start, end) as NodeReadableStream)
    }
    return Readable.from(this.readHeader(start, end), { objectMode: false })
  }

  /**
   * Bytes `start` to `end`, cut at the source's end. A damaged ZIP makes yauzl
   * ask past it; yauzl then fails on the bytes it is short of, where a range the
   * source refuses would throw outside any handler and end the process.
   */
  private readWithin(start: number, end: number): ReadableStream<Uint8Array> {
    const to = Math.min(end, this.source.size)
    return this.source.readRange(Math.min(start, to), to)
  }

  private held(start: number, end: number): Buffer | null {
    const window = this.window
    if (!window || start < window.start || end > window.start + window.bytes.length) return null
    return window.bytes.subarray(start - window.start, end - window.start)
  }

  private async *readHeader(start: number, end: number): AsyncGenerator<Buffer> {
    const held = this.held(start, end)
    if (held) {
      yield held
      return
    }
    const bytes = Buffer.from(await new Response(this.readWithin(start, start + HEADER_READ_AHEAD)).arrayBuffer())
    this.window = { start, bytes }
    yield bytes.subarray(0, end - start)
  }
}

/**
 * Open a ZIP whose bytes are read by range, as they are needed. Nothing holds
 * the whole ZIP, in memory or on disk: on a host whose disk is memory, such
 * as a Worker's /tmp, a large ZIP fits only this way.
 */
async function openZipFromRanges(source: RangedBytes): Promise<ZipReader> {
  return openZipReader((callback) =>
    yauzl.fromRandomAccessReader(new RangedBytesReader(source), source.size, { ...ZIP_OPEN_OPTIONS, autoClose: false }, callback))
}

/**
 * A ZIP as bytes, as a path to one on disk, or as bytes read by range (both read
 * on demand; prefer them when the ZIP is not already in memory).
 */
export type ZipSource = Buffer | { filePath: string } | RangedBytes

export function openZipSource(zip: ZipSource): Promise<ZipReader> {
  if (Buffer.isBuffer(zip)) return openZipFromBuffer(zip)
  return 'filePath' in zip ? openZipFromFile(zip.filePath) : openZipFromRanges(zip)
}

async function openZipReader(open: (callback: ZipOpenCallback) => void): Promise<ZipReader> {
  const { zipFile, entries: entryMetas, rawEntries } = await openAndCollectEntries(open)
  let closed = false

  return {
    entries: entryMetas,

    async readEntry(fileName: string, maxBytes?: number): Promise<Buffer> {
      if (closed) throw new Error('ZipReader has been closed')
      const rawEntry = rawEntries.get(fileName)
      if (!rawEntry) {
        throw new Error(`Entry not found in ZIP: ${fileName}`)
      }

      const readStream = await openReadStream(zipFile, rawEntry)
      const chunks: Buffer[] = []
      let totalBytes = 0
      let settled = false

      return new Promise<Buffer>((resolve, reject) => {
        readStream.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (maxBytes !== undefined && totalBytes > maxBytes) {
            settled = true
            readStream.destroy()
            reject(new ZipExtractionSizeError(maxBytes, totalBytes))
            return
          }
          chunks.push(chunk)
        })
        readStream.on('end', () => { if (!settled) resolve(Buffer.concat(chunks)) })
        readStream.on('error', (err) => {
          if (settled) return
          settled = true
          // yauzl forwards decoder errors without necessarily destroying the
          // entry stream. Release its underlying file reference on this path.
          readStream.destroy()
          reject(err)
        })
      })
    },

    async openEntryStream(fileName: string, maxBytes?: number): Promise<Readable> {
      if (closed) throw new Error('ZipReader has been closed')
      const rawEntry = rawEntries.get(fileName)
      if (!rawEntry) {
        throw new Error(`Entry not found in ZIP: ${fileName}`)
      }

      const readStream = await openReadStream(zipFile, rawEntry)
      if (maxBytes === undefined) {
        // Stored entries in yauzl 3.3.0 use a custom destroy() that does not
        // close like a Node stream. Give iterators the same pipeline cleanup
        // as limited reads until https://github.com/thejoshwolfe/yauzl/issues/180 is fixed.
        const stream = new PassThrough()
        pipeline(readStream, stream, () => {})
        return stream
      }

      let totalBytes = 0
      const limited = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          totalBytes += chunk.length
          if (totalBytes > maxBytes) {
            callback(new ZipExtractionSizeError(maxBytes, totalBytes))
            return
          }
          callback(null, chunk)
        },
      })
      // pipeline ends the entry's stream when the limit fails it or the
      // consumer stops early, and fails `limited` when the entry fails.
      pipeline(readStream, limited, () => {})
      return limited
    },

    async extractEntry(fileName: string, destPath: string, maxBytes?: number): Promise<number> {
      if (closed) throw new Error('ZipReader has been closed')
      const rawEntry = rawEntries.get(fileName)
      if (!rawEntry) {
        throw new Error(`Entry not found in ZIP: ${fileName}`)
      }

      const readStream = await openReadStream(zipFile, rawEntry)
      const writeStream = fs.createWriteStream(destPath)
      let totalBytes = 0

      return new Promise<number>((resolve, reject) => {
        let errored = false
        const onError = (err: Error) => {
          if (errored) return
          errored = true
          readStream.destroy()
          writeStream.destroy()
          // Defer unlink until writeStream releases the file descriptor
          writeStream.once('close', () => fs.unlink(destPath, () => {}))
          reject(err)
        }

        readStream.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (maxBytes !== undefined && totalBytes > maxBytes) {
            onError(new ZipExtractionSizeError(maxBytes, totalBytes))
            return
          }
          if (!writeStream.write(chunk)) {
            readStream.pause()
            writeStream.once('drain', () => readStream.resume())
          }
        })

        readStream.on('error', onError)
        writeStream.on('error', onError)

        readStream.on('end', () => {
          writeStream.end(() => resolve(totalBytes))
        })
      })
    },

    close() {
      if (!closed) {
        closed = true
        zipFile.close()
      }
    },
  }
}

function openAndCollectEntries(open: (callback: ZipOpenCallback) => void): Promise<{
  zipFile: yauzl.ZipFile
  entries: ZipEntryMeta[]
  rawEntries: Map<string, yauzl.Entry>
}> {
  return new Promise((resolve, reject) => {
    open((err, zipFile) => {
      if (err || !zipFile) {
        reject(err || new Error('Failed to open ZIP'))
        return
      }

      const entries: ZipEntryMeta[] = []
      const rawEntries = new Map<string, yauzl.Entry>()

      zipFile.on('entry', (entry: yauzl.Entry) => {
        const isDirectory = entry.fileName.endsWith('/')
        // The high byte of versionMadeBy is the host system; 3 is Unix, the
        // one that keeps a mode in the high half of the external attributes.
        const unixMode = entry.versionMadeBy >> 8 === 3 ? (entry.externalFileAttributes >>> 16) & 0o777 : undefined
        entries.push({
          fileName: entry.fileName,
          uncompressedSize: entry.uncompressedSize,
          compressedSize: entry.compressedSize,
          isDirectory,
          ...(unixMode !== undefined ? { mode: unixMode } : {}),
        })
        if (!isDirectory) {
          rawEntries.set(entry.fileName, entry)
        }
        zipFile.readEntry()
      })

      zipFile.on('end', () => resolve({ zipFile, entries, rawEntries }))
      zipFile.on('error', (walkErr: Error) => {
        // The zip opened but the entry walk failed (e.g. a damaged central
        // directory). No ZipReader is ever constructed on this path, so no
        // caller can close the file — release it here before rejecting.
        // Harmless for buffer-backed zips, which hold no file descriptor.
        try {
          zipFile.close()
        } catch {
          // already closed
        }
        reject(walkErr)
      })

      zipFile.readEntry()
    })
  })
}

function openReadStream(zipFile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err || new Error('Failed to open read stream'))
        return
      }
      resolve(stream as Readable)
    })
  })
}

// ============================================================================
// Writing (yazl)
// ============================================================================

export async function createZipBuffer(files: Record<string, Buffer | string>): Promise<Buffer> {
  const zipFile = new yazl.ZipFile()

  for (const [filePath, content] of Object.entries(files)) {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
    zipFile.addBuffer(buf, filePath)
  }

  zipFile.end()

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    const passThrough = new PassThrough()

    passThrough.on('data', (chunk: Buffer) => chunks.push(chunk))
    passThrough.on('end', () => resolve(Buffer.concat(chunks)))
    passThrough.on('error', reject)

    zipFile.outputStream.pipe(passThrough)
    zipFile.outputStream.on('error', reject)
  })
}

export async function writeZipFile(
  filePath: string,
  files: Record<string, Buffer | string>,
): Promise<void> {
  const zipFile = new yazl.ZipFile()

  for (const [entryPath, content] of Object.entries(files)) {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
    zipFile.addBuffer(buf, entryPath)
  }

  zipFile.end()

  return new Promise<void>((resolve, reject) => {
    const writeStream = fs.createWriteStream(filePath)
    writeStream.on('finish', () => resolve())
    writeStream.on('error', reject)
    zipFile.outputStream.pipe(writeStream)
    zipFile.outputStream.on('error', reject)
  })
}

// ============================================================================
// Helpers
// ============================================================================

export function detectZipPrefix(entries: ZipEntryMeta[]): string {
  const fileEntries = entries.filter(
    (e) => !e.isDirectory && !e.fileName.startsWith('__MACOSX/')
  )

  if (fileEntries.length === 0) return ''

  const firstSegments = new Set<string>()
  for (const entry of fileEntries) {
    const slashIdx = entry.fileName.indexOf('/')
    if (slashIdx === -1) return ''
    firstSegments.add(entry.fileName.substring(0, slashIdx + 1))
  }

  return firstSegments.size === 1 ? firstSegments.values().next().value! : ''
}
