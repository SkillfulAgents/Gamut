import fs from 'node:fs'
import path from 'node:path'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { test, expect, type Page } from '@playwright/test'
import { createAgent, uniqueName } from '../helpers/agents'

const file = 'Operating plan.xlsx'
const fixture = path.resolve('e2e/fixtures/operating-plan.xlsx')

async function openWorkbook(page: Page, name: string, variant: 'valid' | 'corrupt' | 'oversize' | 'partial' = 'valid') {
  const agent = await createAgent(page.request, name)
  const dir = path.join(process.env.SUPERAGENT_DATA_DIR!, 'agents', agent.slug, 'workspace')
  fs.mkdirSync(dir, { recursive: true })
  if (variant === 'oversize') {
    fs.writeFileSync(path.join(dir, file), '')
    fs.truncateSync(path.join(dir, file), 32 * 1024 * 1024 + 1)
  } else if (variant === 'partial') {
    const contents = unzipSync(fs.readFileSync(fixture))
    contents['xl/sharedStrings.xml'] = strToU8('<broken')
    fs.writeFileSync(path.join(dir, file), zipSync(contents))
  } else if (variant === 'corrupt') fs.writeFileSync(path.join(dir, file), 'Incomplete workbook')
  else fs.copyFileSync(fixture, path.join(dir, file))
  const bookmark = await page.request.put(`/api/agents/${agent.slug}/bookmarks`, {
    data: [{ name: file, file: '/workspace/' + file }],
  })
  expect(bookmark.ok()).toBeTruthy()
  await page.goto('/agents/' + agent.slug)
  await page.getByRole('button', { name: file, exact: true }).click()
  return page.getByLabel('Workbook preview')
}

async function goTo(page: Page, ref: string) {
  const address = page.getByRole('textbox', { name: 'Cell or range' })
  await address.fill(ref)
  await address.press('Enter')
  await expect(address).toHaveValue(ref)
}

test('renders workbook values and charts and keeps range feedback on the correct cells', async ({ page }, info) => {
  const preview = await openWorkbook(page, uniqueName(info, 'Workbook review'))
  await page.getByTestId('tray-fullscreen').click()
  await expect(preview.getByLabel('Cell content')).toHaveText('Regional operating plan')
  // Recover actual chart-series pixels from the rendered canvas, below the table.
  await expect.poll(() => preview.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
    const copy = document.createElement('canvas')
    copy.width = canvas.width
    copy.height = canvas.height
    const ctx = copy.getContext('2d')!
    ctx.drawImage(canvas, 0, 0)
    const bottom = Math.floor(canvas.height / 2)
    const { data } = ctx.getImageData(0, bottom, canvas.width, canvas.height - bottom)
    let seriesPixels = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 119 && data[i + 1] === 167 && data[i + 2] === 156) seriesPixels++
    }
    return seriesPixels
  })).toBeGreaterThan(100)

  await goTo(page, 'E9')
  await expect(preview.getByLabel('Cell content')).toHaveText('=SUM(E5:E8)')
  await goTo(page, 'B5:D8')
  await expect(preview.getByLabel('Cell content')).toHaveText('184')
  await preview.getByRole('button', { name: 'Comment on selection' }).click()
  const overlay = preview.locator('[data-comment-overlay]')
  await expect(overlay).toContainText('Sheet Overview: B5:D8')
  await overlay.getByRole('textbox').fill('Check the monthly rollup.')
  await overlay.getByRole('button', { name: 'Add' }).click()

  const pin = preview.getByText('1', { exact: true })
  // Hit the rendered grid directly beneath the numbered pin. This proves its
  // geometry against the actual interactive cells, including after a zoom.
  async function verifyPin() {
    await expect(pin).toBeVisible()
    const box = (await pin.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(preview.getByRole('textbox', { name: 'Cell or range' })).toHaveValue('B5')
  }
  await verifyPin()
  await preview.getByTitle('Zoom in', { exact: true }).click()
  await verifyPin()
  await goTo(page, 'B65')
  await expect(pin).toHaveCount(0)
  await goTo(page, 'B5')
  await verifyPin()

  await preview.getByRole('button', { name: 'Regions', exact: true }).click()
  await expect(pin).toHaveCount(0)
  await expect(preview.getByLabel('Cell content')).toHaveText('Region')
  await goTo(page, 'C6001')
  await expect(preview.getByLabel('Cell content')).toHaveText('7000')
  await preview.getByLabel('Comment on selection').click()
  await expect(overlay).toContainText('Sheet Regions: C6001')
  await overlay.getByRole('textbox').fill('Confirm the final period.')
  await overlay.getByRole('button', { name: 'Add' }).click()
  await expect(preview.getByText('2', { exact: true })).toBeVisible()
  await preview.getByRole('button', { name: 'Overview', exact: true }).click()
  await expect(preview.getByText('2', { exact: true })).toHaveCount(0)
  await expect(pin).toBeVisible()
  await page.getByRole('button', { name: 'Exit full screen' }).click()
  await page.getByTestId('file-preview-tray').getByRole('button', { name: 'Submit' }).click()
  const draft = page.getByTestId('home-message-input')
  await expect(draft).toContainText('Sheet Overview: B5:D8')
  await expect(draft).toContainText('Check the monthly rollup.')
  await expect(draft).toContainText('Sheet Regions: C6001')
  await expect(draft).toContainText('Confirm the final period.')
  await expect(pin).toHaveCount(0)
})

test('keeps the original download available for an unreadable workbook', async ({ page }, info) => {
  const preview = await openWorkbook(page, uniqueName(info, 'Unreadable workbook'), 'corrupt')
  await expect(preview.getByText('Unable to preview this workbook.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Download file' })).toBeVisible()
  await expect(preview.getByRole('button', { name: 'Comment on selection' })).toHaveCount(0)
})

test('warns about a broken shared part and preserves readable worksheet values', async ({ page }, info) => {
  const preview = await openWorkbook(page, uniqueName(info, 'Partially readable'), 'partial')
  await expect(preview.getByText('Some cell values or formatting could not be read from this workbook.')).toBeVisible()
  await goTo(page, 'B5')
  await expect(preview.getByLabel('Cell content')).toHaveText('184')
  await expect(page.getByRole('link', { name: 'Download file' })).toBeVisible()
})

test('bounds the download of an oversized workbook', async ({ page }, info) => {
  const preview = await openWorkbook(page, uniqueName(info, 'Large workbook'), 'oversize')
  await expect(preview.getByText('This workbook exceeds the 32 MB preview limit.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Download file' })).toBeVisible()
})

test('repositions a keyboard comment from a dragged range while preserving its text', async ({ page }, info) => {
  const preview = await openWorkbook(page, uniqueName(info, 'Reposition feedback'))
  await page.getByTestId('tray-fullscreen').click()
  await expect(preview.getByLabel('Cell content')).toHaveText('Regional operating plan')
  // Points inside B5, D7 and E5 of this generated worksheet at its default zoom.
  const grid = (await preview.locator('canvas').boundingBox())!
  await page.mouse.move(grid.x + 225, grid.y + 167)
  await page.mouse.down()
  await page.mouse.move(grid.x + 450, grid.y + 239, { steps: 5 })
  await page.mouse.up()
  await expect(preview.getByLabel('Cell or range')).toHaveValue('B5:D7')
  await page.keyboard.press('c')
  const overlay = preview.locator('[data-comment-overlay]')
  await expect(overlay).toContainText('Sheet Overview: B5:D7')
  await overlay.getByRole('textbox').fill('Review the North total.')
  await page.mouse.click(grid.x + 550, grid.y + 167)
  await expect(overlay).toContainText('Sheet Overview: E5')
  await page.getByRole('button', { name: 'Exit full screen' }).click()
  await expect(overlay.getByRole('textbox')).toHaveValue('Review the North total.')
  await expect.poll(async () => {
    const pane = (await preview.boundingBox())!
    const box = (await overlay.boundingBox())!
    return box.x >= pane.x && box.x + box.width <= pane.x + pane.width + 1
  }).toBe(true)
  await overlay.getByRole('button', { name: 'Add' }).click()
  await page.getByRole('button', { name: 'Full screen' }).click()
  await expect(preview.getByText('1', { exact: true })).toBeVisible()
  await page.getByTitle('Remove comment').click()
  await expect(preview.getByText('1', { exact: true })).toHaveCount(0)
})
