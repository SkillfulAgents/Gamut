import type { R2Bucket } from 'cloudflare:workers'

/** An R2 bucket in memory, for tests: whole objects or a byte range of one, and lists in pages of `pageSize`. */
export function memoryR2Bucket(pageSize = 1000): R2Bucket & { keys(): string[] } {
  const objects = new Map<string, { bytes: Uint8Array; uploaded: Date }>()
  const bytesOf = async (value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string): Promise<Uint8Array> => {
    if (typeof value === 'string') return new TextEncoder().encode(value)
    // Copied by construction: a Node Buffer's slice() is a view on its pool, whose `buffer` is the whole pool.
    if (value instanceof Uint8Array) return new Uint8Array(value)
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
    return new Uint8Array(await new Response(value).arrayBuffer())
  }
  const described = (key: string) => ({ key, size: objects.get(key)!.bytes.byteLength, uploaded: objects.get(key)!.uploaded })
  return {
    keys: () => [...objects.keys()].sort(),
    async get(key, options) {
      const stored = objects.get(key)
      if (!stored) return null
      const offset = options?.range?.offset ?? 0
      const bytes = stored.bytes.slice(offset, options?.range?.length === undefined ? undefined : offset + options.range.length)
      return { ...described(key), body: new Response(bytes.slice()).body!, arrayBuffer: async () => bytes.slice().buffer }
    },
    async head(key) {
      return objects.has(key) ? described(key) : null
    },
    async put(key, value) {
      objects.set(key, { bytes: await bytesOf(value), uploaded: new Date() })
      return {}
    },
    async createMultipartUpload(key) {
      const parts = new Map<number, Uint8Array>()
      return {
        async uploadPart(partNumber, value) {
          parts.set(partNumber, await bytesOf(value))
          return { partNumber, etag: `part-${partNumber}` }
        },
        async complete(done) {
          const bytes = await bytesOf(new Blob(done.map((part) => parts.get(part.partNumber)! as Uint8Array<ArrayBuffer>)).stream())
          objects.set(key, { bytes, uploaded: new Date() })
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
      const prefix = options.prefix ?? ''
      // With a delimiter, the keys below a folder count as that one folder.
      const found = new Map<string, boolean>()
      for (const key of [...objects.keys()].sort().filter((key) => key.startsWith(prefix))) {
        const end = options.delimiter ? key.indexOf(options.delimiter, prefix.length) : -1
        if (end < 0) found.set(key, false)
        else found.set(key.slice(0, end + options.delimiter!.length), true)
      }
      const all = [...found]
      const start = options.cursor ? Number(options.cursor) : 0
      const page = all.slice(start, start + Math.min(pageSize, options.limit ?? pageSize))
      const next = start + page.length
      return {
        objects: page.filter(([, folder]) => !folder).map(([key]) => described(key)),
        delimitedPrefixes: page.filter(([, folder]) => folder).map(([key]) => key),
        truncated: next < all.length,
        ...(next < all.length ? { cursor: String(next) } : {}),
      }
    },
  }
}
