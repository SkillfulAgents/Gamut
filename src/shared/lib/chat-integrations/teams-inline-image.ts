import { agentRegistry } from '../agent-actor'
import { chunksOf } from '../agent-actor/jsonl-files'
import { imageDimensions } from '../utils/image-dimensions'
import { NoImageError } from './chat-visuals'

const MAX_BYTES = 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Count GIF image descriptors by walking the blocks, so a byte in compressed data cannot look like a frame. */
function singleFrameGif(data: Buffer): boolean {
  const paletteBytes = (flags: number) => (flags & 0x80) ? 3 * (2 << (flags & 7)) : 0
  let pos = 13 + paletteBytes(data[10])
  let hasFrame = false
  while (pos < data.length) {
    const block = data[pos++]
    if (block === 0x3b) return hasFrame // trailer
    if (block === 0x2c) { // image descriptor, optional local palette and LZW code size
      if (hasFrame || pos + 9 > data.length) return false
      hasFrame = true
      pos += 10 + paletteBytes(data[pos + 8])
    } else if (block === 0x21) {
      pos++ // extension label, then the same sub-block layout as image data
    } else {
      return false
    }
    while (pos < data.length && data[pos] !== 0) pos += 1 + data[pos]
    pos++
  }
  return false
}

/** Identify the bytes that will actually be posted, independently of the filename. */
function inlineMime(data: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | undefined {
  if (data.length > MAX_BYTES) return undefined
  const size = imageDimensions(data)
  if (!size || size.width <= 0 || size.height <= 0 || size.width > 1024 || size.height > 1024) return undefined
  if (data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg'
  if (data.subarray(0, 3).toString('ascii') === 'GIF' && singleFrameGif(data)) return 'image/gif'
  return undefined
}

export async function teamsInlineImage(data: Buffer, agentSlug?: string, deadline = Infinity) {
  const mime = inlineMime(data)
  if (mime) return { data, mime }

  // Already supported images work even while the agent is asleep. The owning agent
  // converts larger visuals and formats Teams cannot display into a static preview.
  if (!agentSlug) throw new NoImageError('No agent available to prepare an image preview')
  const { container } = agentRegistry.get(agentSlug)
  if ((await container.status()).status !== 'running') throw new NoImageError('Agent is not running')
  const timeout = Math.min(deadline - Date.now(), 15_000)
  if (timeout <= 0) throw new NoImageError('No time left to prepare an image preview')
  const signal = AbortSignal.timeout(timeout)
  try {
    const response = await container.fetch('/render/chat-image', {
      method: 'POST', body: new Uint8Array(data), headers: { 'Content-Type': 'application/octet-stream' },
      signal,
    })
    if (response.status === 404 || response.status === 413 || response.status === 422) {
      // Old containers have no route. New ones can decline oversized or unreadable files.
      throw new NoImageError('Image preview unavailable')
    }
    if (!response.ok || !response.body) throw new Error(`Image preview failed (HTTP ${response.status})`)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of chunksOf(response.body)) {
      size += chunk.length
      if (size > MAX_BYTES) throw new Error('Image preview exceeded the Teams byte limit')
      chunks.push(chunk)
    }
    const preview = Buffer.concat(chunks, size)
    const previewMime = inlineMime(preview)
    if (!previewMime) throw new Error('Image preview did not meet Teams inline limits')
    return { data: preview, mime: previewMime }
  } catch (error) {
    if (signal.aborted) throw new NoImageError('Image preview timed out')
    throw error
  }
}
