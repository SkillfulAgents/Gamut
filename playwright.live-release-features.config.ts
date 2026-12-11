import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.E2E_BASE_URL?.trim()
if (!baseURL) {
  throw new Error('E2E_BASE_URL is required: the URL of the running host to check (see e2e/live/release-features/README.md)')
}

export default defineConfig({
  testDir: './e2e/live/release-features',
  testMatch: ['**/*.spec.ts'],
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR ?? 'test-results/live-release-features',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  // A cold agent start plus several real model turns.
  timeout: 12 * 60_000,
  // A remote host answers slower than the local mock server the page objects were written against.
  expect: { timeout: 15_000 },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: process.env.PLAYWRIGHT_HTML_REPORT ?? 'playwright-report/live-release-features' }],
  ],
  use: {
    baseURL,
    storageState: process.env.E2E_STORAGE_STATE?.trim() || undefined,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'live-chromium', use: { ...devices['Desktop Chrome'] } }],
})
