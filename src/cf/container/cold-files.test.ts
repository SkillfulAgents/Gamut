import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { coldFilesHandler } from './cold-files.mjs'

const HASH = 'c'.repeat(64)
const BYTES = '0123456789'

let server: http.Server | undefined

afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
})

/** The server for one cold file, with a store that answers ranges, or (`whole`) ignores them. */
async function serving(whole = false) {
  const asked: string[] = []
  const store = async (input: string, init: { headers?: { range?: string } } = {}): Promise<Response> => {
    asked.push(`${new URL(input).pathname} ${init.headers?.range ?? 'whole'}`)
    const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.range ?? '')
    return range && !whole ? new Response(BYTES.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 }) : new Response(BYTES)
  }
  const files = [{ path: 'media/launch video.mp4', hash: HASH, size: BYTES.length, mode: 0o644, mtimeMs: Date.UTC(2026, 9, 22, 12), kind: 'file' }]
  server = http.createServer(coldFilesHandler({ files, store: 'http://workspace.internal', fetch: store as unknown as typeof fetch }))
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked }
}

describe('the cold files server', () => {
  it("lists a cold file under its folders, with its size and time", async () => {
    const { origin, asked } = await serving()

    const root = await fetch(`${origin}/`, { method: 'PROPFIND', headers: { depth: '1' } })
    const folder = await (await fetch(`${origin}/media/`, { method: 'PROPFIND', headers: { depth: '1' } })).text()

    expect(root.status).toBe(207)
    expect(await root.text()).toContain('<d:href>/media/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>')
    expect(folder).toContain('<d:href>/media/launch%20video.mp4</d:href>')
    expect(folder).toContain('<d:getcontentlength>10</d:getcontentlength><d:getlastmodified>Thu, 22 Oct 2026 12:00:00 GMT</d:getlastmodified>')
    expect((await fetch(`${origin}/drafts/`, { method: 'PROPFIND', headers: { depth: '1' } })).status).toBe(404)
    expect(asked).toEqual([])
  })

  it('reads a file from the store by its hash, whole or only the bytes asked for', async () => {
    const { origin, asked } = await serving()
    const file = `${origin}/media/launch%20video.mp4`

    const whole = await fetch(file)
    const part = await fetch(file, { headers: { range: 'bytes=2-5' } })
    const tail = await fetch(file, { headers: { range: 'bytes=8-' } })

    expect([whole.status, await whole.text()]).toEqual([200, BYTES])
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 2-5/10', '2345'])
    expect([tail.status, tail.headers.get('content-range'), await tail.text()]).toEqual([206, 'bytes 8-9/10', '89'])
    expect(asked).toEqual([`/blobs/${HASH} whole`, `/blobs/${HASH} bytes=2-5`, `/blobs/${HASH} bytes=8-9`])
  })

  it('fails a read when the store answers a range with the whole file', async () => {
    const { origin } = await serving(true)

    const part = await fetch(`${origin}/media/launch%20video.mp4`, { headers: { range: 'bytes=2-5' } })

    expect(part.status).toBe(502)
  })
})
