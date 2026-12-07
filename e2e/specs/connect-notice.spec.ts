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
    // Radix makes a dialog opened over another the top layer a render after it
    // appears; until then Escape and outside clicks still belong to the directory.
    await expect(notice).toHaveCSS('pointer-events', 'auto')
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

// YouTube API Services Developer Policies III.A.1, III.A.2 and III.D.2 (SUP-1916).
test('connecting YouTube shows the YouTube notice, and its links leave the app', async ({ page }) => {
  const appPage = new AppPage(page)
  await appPage.goto()
  await appPage.waitForAgentsLoaded()
  await page.getByTestId('settings-button').click()
  await page.getByTestId('settings-nav-connections').click()
  await page.getByTestId('connections-add-button').first().click()
  const directory = page.getByRole('dialog', { name: 'Add New Connection' })
  await page.getByTestId('directory-tab-apis').click()
  await directory.getByPlaceholder('Search APIs...').fill('YouTube')
  await directory.getByTestId('directory-connect-api-youtube').click()

  const notice = page.getByRole('dialog', { name: 'Connect YouTube' })
  await expect(notice).toContainText('This connection uses YouTube API Services.')
  await expect(notice).toContainText('You can remove Gamut’s access at any time, in Gamut or from Google’s security settings.')
  const links = {
    'YouTube Terms of Service': 'https://www.youtube.com/t/terms',
    'Gamut’s privacy policy': 'https://www.gamut.so/pages/privacy-policy',
    'Google Privacy Policy': 'https://www.google.com/policies/privacy',
    'Google’s security settings': 'https://security.google.com/settings/security/permissions',
  }
  for (const [name, href] of Object.entries(links)) {
    const link = notice.getByRole('link', { name })
    await expect(link).toHaveAttribute('href', href)
    await expect(link).toHaveAttribute('target', '_blank')
  }
  await notice.getByRole('button', { name: 'Cancel' }).click()
  await expect(notice).toBeHidden()
})
