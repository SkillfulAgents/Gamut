import { describe, expect, it } from 'vitest'
import { packDownload } from './workspace-pack.mjs'

/** A store holding `bytes` at one URL that answers ranges, and what it was asked. */
function rangedStore(bytes: Uint8Array, { ranges = true } = {}) {
  let open = 0
  const seen = { requests: 0, mostAtOnce: 0, aborted: 0 }
  const fetch = async (_url: string, init: { headers: { range: string }; signal: AbortSignal }) => {
    seen.requests++
    open++
    seen.mostAtOnce = Math.max(seen.mostAtOnce, open)
    init.signal.addEventListener('abort', () => seen.aborted++)
    try {
      // Parts answer out of order: later ones first.
      await new Promise((resolve) => setTimeout(resolve, 20 - seen.requests))
      if (!ranges) return new Response(bytes)
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range)!.map(Number)
      const last = Math.min(end, bytes.length - 1)
      return new Response(bytes.slice(start, last + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${last}/${bytes.length}` } })
    } finally {
      open--
    }
  }
  return { fetch: fetch as unknown as typeof globalThis.fetch, seen }
}

const read = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())

describe('packDownload', () => {
  const pack = Uint8Array.from({ length: 1000 }, (_, i) => i % 251)

  it('downloads the pack in parts, a few at a time, and gives its bytes in order', async () => {
    const store = rangedStore(pack)

    const bytes = await read(packDownload('http://workspace.internal/pack/p.tar.zst', store.fetch, { partBytes: 64, atOnce: 4 }))

    expect(bytes).toEqual(pack)
    expect(store.seen.requests).toBe(16)
    expect(store.seen.mostAtOnce).toBeLessThanOrEqual(4)
  })

  it('streams the whole pack when the store answers without ranges', async () => {
    const store = rangedStore(pack, { ranges: false })

    const bytes = await read(packDownload('http://workspace.internal/pack/p.tar.zst', store.fetch, { partBytes: 64, atOnce: 4 }))

    expect(bytes).toEqual(pack)
    expect(store.seen.requests).toBe(1)
  })

  it('stops the parts still downloading when the reader cancels', async () => {
    const store = rangedStore(pack)
    const reader = packDownload('http://workspace.internal/pack/p.tar.zst', store.fetch, { partBytes: 64, atOnce: 4 }).getReader()

    await reader.read()
    await reader.cancel()

    expect(store.seen.requests).toBeLessThan(16)
    expect(store.seen.aborted).toBeGreaterThan(0)
  })

  it('fails when a part fails', async () => {
    const store = rangedStore(pack)
    const failing = (async (url: string, init: { headers: { range: string }; signal: AbortSignal }) =>
      init.headers.range.startsWith('bytes=128-') ? new Response('the store is away', { status: 503 }) : store.fetch(url, init as never)) as unknown as typeof fetch

    await expect(read(packDownload('http://workspace.internal/pack/p.tar.zst', failing, { partBytes: 64, atOnce: 4 }))).rejects.toThrow('reading the pack: 503')
  })
})
