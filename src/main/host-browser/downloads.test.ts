import { describe, expect, it, vi } from 'vitest'
import { DownloadTooLargeError, MAX_BROWSER_DOWNLOAD_BYTES, streamBrowserDownload } from './downloads'

describe('streamBrowserDownload', () => {
  it('forwards the first chunk before the provider finishes and propagates cancellation', async () => {
    const chunk = Uint8Array.of(1, 2, 3)
    const cancel = vi.fn()
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(chunk) },
      cancel,
    })
    const reader = (await streamBrowserDownload(new Response(upstream))).getReader()
    expect((await reader.read()).value).toBe(chunk)
    await reader.cancel()
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
  })

  it('rejects an oversized Content-Length before sending headers and cancels the upstream body', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }), {
      headers: { 'content-length': String(MAX_BROWSER_DOWNLOAD_BYTES + 1) },
    })
    await expect(streamBrowserDownload(response)).rejects.toBeInstanceOf(DownloadTooLargeError)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([null, '1'])('enforces the limit while streaming with Content-Length %s', async (length) => {
    const chunk = new Uint8Array(1024 * 1024)
    const cancel = vi.fn()
    const source = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(chunk) }, cancel })
    const response = new Response(source, { headers: length ? { 'content-length': length } : {} })
    const reader = (await streamBrowserDownload(response)).getReader()
    for (let read = 0; read < MAX_BROWSER_DOWNLOAD_BYTES; read += chunk.length) {
      expect((await reader.read()).value).toBe(chunk)
    }
    await expect(reader.read()).rejects.toBeInstanceOf(DownloadTooLargeError)
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
  })

  it('serves an empty file', async () => {
    const stream = await streamBrowserDownload(new Response(null))
    expect(await stream.getReader().read()).toEqual({ done: true, value: undefined })
  })
})
