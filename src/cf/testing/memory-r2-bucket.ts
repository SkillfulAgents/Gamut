import type { R2Bucket, R2Object } from 'cloudflare:workers'

type Stored = { bytes: Uint8Array; customMetadata?: Record<string, string>; size?: number; uploaded?: Date; version?: string }

/**
 * An R2 bucket in memory, for tests: objects with their metadata, read whole or by range, and
 * lists in key order, in pages of `pageSize`. `objects` is what it holds; there a `size` stands
 * for more bytes than a test can hold. Each upload gets a version of its own; a seeded object has 'seeded'.
 */
export function memoryR2Bucket(pageSize = 1000): R2Bucket & { keys(): string[]; objects: Map<string, Stored> } {
  const objects = new Map<string, Stored>()
  const bytesOf = async (value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string): Promise<Uint8Array> => {
    if (typeof value === 'string') return new TextEncoder().encode(value)
    if (value instanceof Uint8Array) return value.slice()
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
    return new Uint8Array(await new Response(value).arrayBuffer())
  }
  let uploads = 0
  const told = (key: string, stored: Stored): R2Object => ({ key, size: stored.size ?? stored.bytes.byteLength, uploaded: stored.uploaded ?? new Date(0), version: stored.version ?? 'seeded', customMetadata: stored.customMetadata })
  const keep = (key: string, bytes: Uint8Array, customMetadata?: Record<string, string>): R2Object => {
    const stored = { bytes, customMetadata, uploaded: new Date(), version: `v${++uploads}` }
    objects.set(key, stored)
    return told(key, stored)
  }
  return {
    objects,
    keys: () => [...objects.keys()].sort(),
    async get(key, options) {
      const stored = objects.get(key)
      if (!stored) return null
      const { offset = 0, length } = options?.range ?? {}
      const bytes = stored.bytes.slice(offset, length === undefined ? undefined : offset + length)
      return { ...told(key, stored), body: new Response(bytes).body!, arrayBuffer: async () => bytes.buffer }
    },
    async head(key) {
      const stored = objects.get(key)
      return stored ? told(key, stored) : null
    },
    async put(key, value, options) {
      return keep(key, await bytesOf(value), options?.customMetadata)
    },
    async createMultipartUpload(key, options) {
      const parts = new Map<number, Uint8Array>()
      return {
        async uploadPart(partNumber, value) {
          parts.set(partNumber, await bytesOf(value instanceof ArrayBuffer ? value : value.slice()))
          return { partNumber, etag: `part-${partNumber}` }
        },
        async complete(done) {
          // As R2 asks: every part but the last is of one size.
          if (new Set(done.slice(0, -1).map((part) => parts.get(part.partNumber)!.byteLength)).size > 1) throw new Error('All parts but the last must be of one size')
          const bytes = await bytesOf(new Blob(done.map((part) => parts.get(part.partNumber)! as Uint8Array<ArrayBuffer>)).stream())
          return keep(key, bytes, options?.customMetadata)
        },
        async abort() {
          parts.clear()
        },
      }
    },
    async delete(keys) {
      for (const key of [keys].flat()) objects.delete(key)
    },
    async list(options = {}) {
      const { prefix = '', cursor, delimiter } = options
      const size = Math.min(options.limit ?? pageSize, pageSize)
      const listed: R2Object[] = []
      const delimitedPrefixes: string[] = []
      // The cursor is the place in key order a page ended at, so a delete between two pages skips nothing.
      let last: string | undefined
      let truncated = false
      for (const key of [...objects.keys()].sort()) {
        if (!key.startsWith(prefix) || (cursor !== undefined && key <= cursor)) continue
        const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1
        const folder = cut === -1 ? undefined : key.slice(0, cut + 1)
        if (folder && delimitedPrefixes.includes(folder)) continue
        if (listed.length + delimitedPrefixes.length === size) {
          truncated = true
          break
        }
        if (folder) delimitedPrefixes.push(folder)
        else listed.push(told(key, objects.get(key)!))
        // Past everything under a key that was listed as a folder.
        last = folder ? `${folder}\uffff` : key
      }
      return { objects: listed, delimitedPrefixes, truncated, ...(truncated ? { cursor: last } : {}) }
    },
  }
}
