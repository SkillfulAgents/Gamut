import type { R2Bucket } from 'cloudflare:workers'

/**
 * An R2 bucket in memory, for tests: whole objects, and lists in pages of `pageSize`. A put of more
 * than `singlePutMaxBytes` is refused, as R2 refuses one of more than 5 GiB.
 */
export function memoryR2Bucket(pageSize = 1000, { singlePutMaxBytes = Infinity } = {}): R2Bucket & { keys(): string[] } {
  const objects = new Map<string, Uint8Array>()
  // Each write of a key gets a new etag, as in R2.
  const etags = new Map<string, string>()
  let writes = 0
  const store = (key: string, bytes: Uint8Array) => {
    objects.set(key, bytes)
    etags.set(key, `etag-${++writes}`)
    return { etag: etags.get(key)! }
  }
  const bytesOf = async (value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string): Promise<Uint8Array> => {
    if (typeof value === 'string') return new TextEncoder().encode(value)
    if (value instanceof Uint8Array) return value.slice()
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
    return new Uint8Array(await new Response(value).arrayBuffer())
  }
  return {
    keys: () => [...objects.keys()].sort(),
    async get(key) {
      const bytes = objects.get(key)
      if (!bytes) return null
      return { etag: etags.get(key)!, body: new Response(bytes.slice()).body!, arrayBuffer: async () => bytes.slice().buffer }
    },
    async head(key) {
      return objects.has(key) ? {} : null
    },
    async put(key, value, options) {
      const bytes = await bytesOf(value)
      if (bytes.byteLength > singlePutMaxBytes) throw new Error('Your proposed upload exceeds the maximum allowed object size.')
      if (options?.onlyIf?.etagMatches !== undefined && etags.get(key) !== options.onlyIf.etagMatches) return null
      return store(key, bytes)
    },
    async createMultipartUpload(key) {
      const parts = new Map<number, Uint8Array>()
      return {
        async uploadPart(partNumber, value) {
          parts.set(partNumber, await bytesOf(value instanceof ArrayBuffer ? value : value.slice()))
          return { partNumber, etag: `part-${partNumber}` }
        },
        async complete(done) {
          store(key, await bytesOf(new Blob(done.map((part) => parts.get(part.partNumber)! as Uint8Array<ArrayBuffer>)).stream()))
          return {}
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
      const all = [...objects.keys()].sort().filter((key) => key.startsWith(options.prefix ?? ''))
      const start = options.cursor ? Number(options.cursor) : 0
      const page = all.slice(start, start + pageSize)
      const next = start + page.length
      return {
        objects: page.map((key) => ({ key, size: objects.get(key)!.byteLength })),
        truncated: next < all.length,
        ...(next < all.length ? { cursor: String(next) } : {}),
      }
    },
  }
}
