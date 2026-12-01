import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import sharp from 'sharp'

/** A static preview for Teams. Sharp lives in the agent container on every deployment. */
export function registerChatImagePreview(app: Hono): void {
  app.post('/render/chat-image', bodyLimit({ maxSize: 20 * 1024 * 1024 }), async c => {
    const input = Buffer.from(await c.req.arrayBuffer())
    try {
      // Read only the first frame of GIF/WebP, including when the original is animated.
      const image = sharp(input, { pages: 1, limitInputPixels: 50_000_000 })
      const { format } = await image.metadata()
      if (!['png', 'jpeg', 'webp', 'gif'].includes(format)) return c.body(null, 422)

      const preview = image.rotate().resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      // Keep text, line art and transparency lossless whenever they fit. Photographs
      // and noisy screenshots can exceed the byte limit even within the pixel limit.
      if (format !== 'jpeg') {
        const png = await preview.clone().png().toBuffer()
        if (png.length <= 1024 * 1024) return c.body(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } })
      }
      const jpeg = await preview.flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer()
      if (jpeg.length > 1024 * 1024) return c.body(null, 422)
      return c.body(new Uint8Array(jpeg), { headers: { 'Content-Type': 'image/jpeg' } })
    } catch {
      return c.body(null, 422)
    }
  })
}
