import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { PNG } from 'pngjs'
import { openHomeSection } from '../helpers/agent-home'
import { deleteAgentViaApi } from '../helpers/agents'

// Provider-facing requests are simulated in this browser regression. The host's
// provisioning, relay and credential paths have separate API integration tests.
test('resuming a Teams directory app preserves its request and gates installation on catalog review', async ({ page, request }) => {
  const name = 'Catalog Review Agent'
  const created = await request.post('/api/agents', { data: { name, description: 'Checks catalog changes' } })
  expect(created.ok()).toBeTruthy()
  const agent = await created.json() as { slug: string }
  const requestId = randomUUID(), directoryId = randomUUID(), id = randomUUID()
  const app = { directoryId, installMode: 'external', name, iconSet: true, installed: false, roundTripVerified: false, publicationStatus: 'submitted' }
  const record = {
    id, provider: 'teams', agentSlug: agent.slug, name, status: 'active', errorMessage: null, hasCredentials: true,
    settings: {}, managementAccess: 'owner', showToolCalls: false, requireApproval: false, sessionTimeout: null,
    model: null, effort: null, speed: null, createdByUserId: null, createdAt: new Date(), updatedAt: new Date(),
    provisionedApp: app, teams: { tenantId: randomUUID(), appId: randomUUID(), deliveryMode: 'https', messagingEndpoint: 'https://relay.test/endpoint' },
  }
  const path = '/api/agent-integrations/agents/' + agent.slug
  let provisioned = false
  try {
    await page.route('**/api/webhook-relay', route => route.fulfill({ json: { available: true } }))
    await page.route('**' + path + '/providers/teams/setup*', route => route.fulfill({ json: { transports: ['relay', 'direct'],
      provisioning: { directoryId, workspace: 'Catalog test', pendingRequestId: requestId } } }))
    await page.route('**' + path, route => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: provisioned ? [record] : [] })
      const { provision } = route.request().postDataJSON().config
      expect(provision).toMatchObject({ directoryId, requestId, name })
      for (const [field, edge] of [['icon', 192], ['outlineIcon', 32]] as const) {
        const image = PNG.sync.read(Buffer.from(provision[field], 'base64'))
        expect([image.width, image.height]).toEqual([edge, edge])
      }
      provisioned = true
      return route.fulfill({ status: 201, json: record })
    })
    await page.route('**/api/agent-integrations/' + id, route => route.fulfill({ json: record }))
    await page.route('**/api/agent-integrations/' + id + '/status', route => route.fulfill({ json: { status: 'active', connected: true, transport: 'relay' } }))
    await page.route('**/api/agent-integrations/' + id + '/app/status', route => {
      app.publicationStatus = 'published'
      return route.fulfill({ json: { data: app } })
    })
    await page.goto('/agents/' + agent.slug)
    await openHomeSection(page, 'External Integrations')
    await page.getByRole('button', { name: 'Set up Microsoft Teams' }).click()
    const dialog = page.getByRole('dialog')
    const intro = dialog.getByRole('button', { name: 'Get started' })
    await expect(intro).toBeVisible()
    await intro.click()
    await expect(dialog.getByLabel('App name in Teams')).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Set up manually' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Resume setup' }).click()
    const card = page.getByTestId('provisioned-app-card')
    await expect(card).toContainText('Pending admin approval')
    await expect(card.getByRole('button', { name: 'Finish install' })).toHaveCount(0)
    await card.getByRole('button', { name: 'Check publication status' }).click()
    await expect(card).toContainText('Published')
    await expect(card.getByRole('button', { name: 'Finish install' })).toBeVisible()
  } finally {
    await deleteAgentViaApi(request, agent)
  }
})
