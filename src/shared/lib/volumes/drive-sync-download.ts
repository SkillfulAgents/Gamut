import { createHash } from 'node:crypto'
import { VolumeError } from './volume-error'

// Composio may parse and serialize JSON or remove a UTF-8 byte order mark.
// Accept a recovery only if it matches Drive's original byte count AND digest.
export async function verifiedDownload(size: number, hash: string, read: (range: string) => Promise<Response>) {
  const mismatch = () => new VolumeError('The provider changed the downloaded bytes. This file was skipped.', 409)
  const bytes = new Uint8Array(size)
  const matches = () => createHash('sha256').update(bytes).digest('hex') === hash
  async function fill(start: number, end: number) {
    const response = await read(`bytes=${start}-${end - 1}`)
    if (!response.body) throw mismatch()
    let offset = start
    for await (const chunk of response.body) {
      if (offset + chunk.length > end) throw mismatch()
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return { offset, json: response.headers.get('content-type')?.includes('json') }
  }
  const { offset, json } = await fill(0, size)
  if (offset === size && matches()) return bytes
  if (offset === size - 3) {
    bytes.copyWithin(3, 0, offset)
    bytes.set([0xef, 0xbb, 0xbf])
    if (matches()) return bytes
  }
  // A range containing just the opening delimiter leaves two fragments
  // that cannot be parsed as a complete object or array by the proxy.
  if (json && size > 1 && (await fill(0, 1)).offset === 1 && (await fill(1, size)).offset === size && matches()) return bytes
  throw mismatch()
}
