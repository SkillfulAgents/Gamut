import { copyFile, mkdir, truncate, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

async function openDeck(page: Page, content: 'valid' | 'corrupt' | 'oversized' = 'valid') {
  const response = await page.request.post('/api/agents', { data: { name: `Slide review ${Date.now()}` } })
  expect(response.ok()).toBe(true)
  const { slug } = await response.json()
  const workspace = path.resolve(process.env.SUPERAGENT_DATA_DIR!, 'agents', slug, 'workspace')
  await mkdir(workspace, { recursive: true })
  const name = 'Launch review.pptx'
  const destination = path.join(workspace, name)
  if (content === 'valid') await copyFile(path.resolve('e2e/fixtures/launch-review.pptx'), destination)
  else {
    await writeFile(destination, 'damaged file')
    if (content === 'oversized') await truncate(destination, 32 * 1024 * 1024 + 1)
  }
  expect((await page.request.put(`/api/agents/${slug}/bookmarks`, {
    data: [{ name: 'Launch review', file: `/workspace/${name}` }],
  })).ok()).toBe(true)
  await page.goto(`/agents/${slug}`)
  await page.getByRole('button', { name: 'Launch review', exact: true }).click()
}

test('renders authored slides and keeps shape, quote and point feedback on the right slide', async ({ page }) => {
  await openDeck(page)
  const viewer = page.getByLabel('PowerPoint preview')
  const title = viewer.getByText('Coastal pickup', { exact: true })
  await expect(title).toBeVisible()
  await expect(page.getByRole('button', { name: 'Previous slide' })).toBeDisabled()

  const slide = page.locator('canvas[aria-label="Slide 1"]')
  // The fixture has a navy cover with a white heading and a cream chart slide.
  const pixel = () => slide.evaluate((el: HTMLCanvasElement) => Array.from(el.getContext('2d')!.getImageData(4, 4, 1, 1).data))
  expect(await pixel()).toEqual([23, 59, 64, 255])
  await page.getByRole('button', { name: 'Full screen' }).click()
  await expect.poll(() => slide.evaluate((el: HTMLCanvasElement) =>
    el.clientWidth > 700 && el.width === Math.round(el.clientWidth * Math.min(window.devicePixelRatio, 2)))).toBe(true)
  const runBox = (await title.boundingBox())!
  await page.mouse.move(runBox.x + 1, runBox.y + runBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(runBox.x + runBox.width - 1, runBox.y + runBox.height / 2, { steps: 8 })
  await page.mouse.up()
  await page.getByRole('button', { name: 'Comment', exact: true }).click()
  const overlay = page.locator('[data-comment-overlay]')
  await expect(overlay).toContainText('Coastal pickup')
  await expect(overlay).toContainText('Slide 1')
  const add = async (text: string) => {
    await page.getByPlaceholder('Add your comment...').fill(text)
    await overlay.getByRole('button', { name: 'Add', exact: true }).click()
  }
  await add('Check the cover wording')
  await page.getByRole('button', { name: 'Next slide' }).click()
  await expect(viewer.getByText('Weekend pickup performance', { exact: true })).toBeVisible()
  const second = page.locator('canvas[aria-label="Slide 2"]')
  const frame = viewer.getByTestId('pptx-slide')
  await expect(frame.getByText('1', { exact: true })).toHaveCount(0)

  // Hit-test the chart body (it has no selectable DOM text).
  const bounds = (await second.boundingBox())!
  // Force a drawer reflow after dispatching the click, before the worker can answer.
  // A shape hit belongs at the original point on the slide even if the paper moves.
  await frame.evaluate(el => {
    el.addEventListener('click', () => { el.style.width = '65%' }, { once: true })
    window.addEventListener('click', () => { el.dataset.clickReachedWindow = 'true' }, { once: true })
  })
  await page.mouse.click(bounds.x + bounds.width * 0.43, bounds.y + bounds.height * 0.52)
  await expect(frame).toHaveAttribute('data-click-reached-window', 'true')
  await expect(overlay).toContainText(/Slide 2.*chart/i)
  await add('Use the same scale next quarter')
  const pin = frame.getByText('2', { exact: true })
  const assertPin = async () => {
    await expect.poll(() => pin.evaluate(el => {
      const area = el.parentElement!.getBoundingClientRect()
      const dot = el.getBoundingClientRect()
      return Math.max(
        Math.abs((dot.x + dot.width / 2 - area.x) / area.width - 0.43),
        Math.abs((dot.y + dot.height / 2 - area.y) / area.height - 0.52),
      )
    })).toBeLessThan(0.01)
  }
  await expect(pin).toBeVisible()
  await assertPin()
  await frame.evaluate(el => el.style.removeProperty('width'))
  await page.getByRole('button', { name: 'Exit full screen' }).click()
  await expect.poll(async () => (await second.boundingBox())!.width).toBeLessThan(bounds.width * 0.7)
  await assertPin()

  await page.getByRole('button', { name: 'Next slide' }).click()
  await expect(viewer.getByText('Validate queue times', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Next slide' })).toBeDisabled()
  const third = (await page.locator('canvas[aria-label="Slide 3"]').boundingBox())!
  await page.mouse.click(third.x + third.width * 0.95, third.y + third.height * 0.95)
  await expect(overlay).toContainText(/Slide 3.*position \(95%, 95%\)/)
  await add('Leave this margin clear')
  await page.getByRole('button', { name: 'Previous slide' }).click()
  await expect(pin).toBeVisible()
  await assertPin()
  await expect(frame.getByText('3', { exact: true })).toHaveCount(0)
  await page.getByTestId('file-preview-tray').getByRole('button', { name: 'Submit' }).click()
  const composer = page.getByTestId('home-message-input')
  for (const text of ['Slide 1', 'Coastal pickup', 'Check the cover wording', 'Slide 2', 'Use the same scale next quarter', 'Slide 3', 'Leave this margin clear']) {
    await expect(composer).toContainText(text)
  }
})

test('displays a recoverable preview error for a damaged presentation', async ({ page }) => {
  await openDeck(page, 'corrupt')
  await expect(page.getByText('PowerPoint preview unavailable')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Hide panel' })).toBeVisible()
})

test('explains the preview size limit for a large presentation', async ({ page }) => {
  await openDeck(page, 'oversized')
  await expect(page.getByText('Presentations over 32 MiB are too large to preview')).toBeVisible()
})
