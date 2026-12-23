import { expect, test } from '@playwright/test'
import { usageChartFixture, usageChartScenarios } from '../helpers/usage-charts'

for (const [name, scenario] of usageChartScenarios) {
  test(name, async ({ page, request, baseURL }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await scenario({ page, request, apiBaseUrl: baseURL!, navigate: path => page.goto(path) })
    expect(errors, 'Chart interactions do not raise renderer errors').toEqual([])
  })
}

test('Usage keeps current Platform credits separate from filters and refreshes both sources', async ({ page }) => {
  const auth = { connected: true, role: 'owner', platformBaseUrl: 'https://example.com', orgId: 'demo' }
  let balanceCents = 100
  let stale = false
  let scans = 0
  await page.route('**/api/platform-auth', route => route.fulfill({ json: auth }))
  await page.route('**/api/platform-auth/billing', route => route.fulfill({ json: {
    connected: true,
    stale,
    billing: {
      configured: true,
      seat: { startingBalanceCents: 20_000, balanceCents },
      orgPool: { poolBalanceCents: 0 },
      subscription: { creditScope: 'seat', currentPeriodEnd: null },
    },
  } }))
  await page.route('**/api/usage?*', route => {
    scans++
    return route.fulfill({ json: usageChartFixture })
  })
  await page.goto('/settings/usage')
  const credits = page.getByRole('region', { name: 'Gamut Platform credits' })
  await expect(credits).toContainText('$199.00 of $200.00 used')
  await expect(credits).toContainText('$1.00 remaining')
  await page.getByRole('radio', { name: '30d' }).click()
  await page.getByRole('button', { name: 'claude-sonnet-4-6', exact: true }).click()
  await expect(page.locator('#usage-overview-heading')).toHaveText('$12.00 / $20.00')
  await expect(credits).toContainText('$199.00 of $200.00 used')
  const beforeRefresh = scans
  balanceCents = 0
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(credits).toContainText('$0.00 remaining')
  await expect.poll(() => scans).toBeGreaterThan(beforeRefresh)
  stale = true
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(credits).toContainText('Current balance unavailable')
  await expect(credits).not.toContainText('remaining')
})
