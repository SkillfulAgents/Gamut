import { test, expect } from '@playwright/test'
import { AppPage } from '../pages/app.page'

test('a Google login opens only from the notice\'s Agree button', async ({ page, context, baseURL }) => {
  let initiated = 0
  await page.route('**/api/connected-accounts/initiate', (route) => {
    initiated++
    return route.fulfill({ json: { connectionId: 'e2e-google', providerSlug: 'googlecalendar', redirectUrl: `${baseURL}/google-sign-in` } })
  })
  await context.route('**/google-sign-in', (route) => route.fulfill({ contentType: 'text/html', body: '<p>Sign in with Google</p>' }))

  const appPage = new AppPage(page)
  await appPage.goto()
  await appPage.waitForAgentsLoaded()
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-nav-connections').click()
  await page.getByTestId('connections-add-button').first().click()
  const directory = page.getByRole('dialog', { name: 'Add New Connection' })
  await page.getByTestId('directory-tab-apis').click()
  await directory.getByPlaceholder('Search APIs...').fill('Google Calendar')
  const connect = directory.getByTestId('directory-connect-api-googlecalendar')
  const notice = page.getByRole('dialog', { name: 'Connect Google Calendar' })

  // Every way out starts nothing, and leaves the directory open underneath.
  const dismissals = [
    () => notice.getByRole('button', { name: 'Cancel' }).click(),
    () => notice.getByRole('button', { name: 'Close' }).click(),
    () => page.keyboard.press('Escape'),
    () => page.mouse.click(5, 5),
  ]
  for (const dismiss of dismissals) {
    await connect.click()
    await expect(notice).toBeVisible()
    await dismiss()
    await expect(notice).toBeHidden()
    await expect(directory).toBeVisible()
    await expect(connect).toBeEnabled()
  }
  expect(initiated).toBe(0)
  expect(context.pages()).toHaveLength(1)

  await connect.click()
  const popupOpened = page.waitForEvent('popup')
  await notice.getByRole('button', { name: 'Agree and continue to Google' }).click()
  const popup = await popupOpened
  await expect(popup.getByText('Sign in with Google')).toBeVisible()
  await expect(notice).toBeHidden()
  expect(initiated).toBe(1)
})
