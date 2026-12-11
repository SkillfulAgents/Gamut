import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { registerChatImagePreview } from './chat-image-preview'

const app = new Hono()
registerChatImagePreview(app)
const preview = (source: Uint8Array) => app.request('/render/chat-image', { method: 'POST', body: new Uint8Array(source) })

it.each(['png', 'webp', 'gif'] as const)('fits a 1440px %s diagram into a static transparent Teams preview', async format => {
  const source = await sharp({ create: { width: 1440, height: 180, channels: 4, background: '#0088cc80' } }).toFormat(format).toBuffer()
  const response = await preview(source)
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('image/png')
  const bytes = Buffer.from(await response.arrayBuffer())
  expect(bytes.length).toBeLessThanOrEqual(1024 * 1024)
  expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 1024, height: 128 })
})

it('keeps a noisy screenshot below the byte limit when its dimensions already fit', async () => {
  const source = await sharp(randomBytes(1024 * 1024 * 3), { raw: { width: 1024, height: 1024, channels: 3 } }).png().toBuffer()
  expect(source.length).toBeGreaterThan(1024 * 1024)
  const response = await preview(source)
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('image/jpeg')
  const bytes = Buffer.from(await response.arrayBuffer())
  expect(bytes.length).toBeLessThanOrEqual(1024 * 1024)
  expect(await sharp(bytes).metadata()).toMatchObject({ format: 'jpeg', width: 1024, height: 1024 })
})

it('shows just the first frame of an animated GIF', async () => {
  const source = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), { raw: { width: 1, height: 2, pageHeight: 1, channels: 3 } })
    .gif({ delay: [50, 50] }).toBuffer()
  expect((await sharp(source).metadata()).pages).toBe(2)
  const response = await preview(source)
  const bytes = Buffer.from(await response.arrayBuffer())
  expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 1, height: 1 })
  expect(await sharp(bytes).removeAlpha().raw().toBuffer()).toEqual(Buffer.from([255, 0, 0]))
})

it('declines an unreadable image without returning it as a preview', async () => {
  expect((await preview(Buffer.from('corrupt image'))).status).toBe(422)
})
