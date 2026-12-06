// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { TeamsConnectionSettings, TeamsSetup } from './teams-setup'
import { makeChatIntegration } from './test-factories'

const APP_ID = 'aea78f5e-77a2-4b06-9694-dfaeda7d2dcd'
const TENANT_ID = '3b984d1f-9e6d-4c6e-a0cc-35b28d001999'
const ENDPOINT = 'https://platform.test/v1/hooks/whep_teams-demo'
const agent = { name: 'Design Agent', slug: 'design', avatar: undefined, description: 'Design reviews' }
const state = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), navigate: vi.fn(), pack: vi.fn(), save: vi.fn(),
  relay: { data: { available: true } as { available: boolean } | undefined, isPending: false, isError: false },
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => state.navigate }))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({ data: agent }) }))
vi.mock('@renderer/hooks/use-agent-integrations', () => ({
  useCreateAgentIntegration: () => ({ mutateAsync: state.create }),
  useUpdateAgentIntegration: () => ({ mutateAsync: state.update, reset: () => {} }),
}))
vi.mock('@renderer/hooks/use-webhook-relay', () => ({ useWebhookRelay: () => state.relay }))
vi.mock('./teams-app-package', () => ({ teamsAppPackage: state.pack }))
vi.mock('@renderer/lib/download', () => ({ saveBlob: state.save }))

const row = (deliveryMode: 'https' | 'socket' = 'https') => makeChatIntegration({
  id: 'i1', provider: 'teams', name: 'Design Agent',
  teams: { appId: APP_ID, tenantId: TENANT_ID, deliveryMode, messagingEndpoint: deliveryMode === 'https' ? ENDPOINT : undefined },
})
function wizard(onIntegrationCreated?: (id: string) => void) {
  render(<Dialog open><DialogContent><TeamsSetup agentSlug="design" onClose={vi.fn()} onIntegrationCreated={onIntegrationCreated} /></DialogContent></Dialog>)
}
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
/** From the first step to Review settings, one field a step. */
function pasteCredentials({ tenantId = TENANT_ID, appId = APP_ID } = {}) {
  click('Next')
  fill('Bot ID', appId)
  click('Next')
  fill('Client secret', 'secret-value')
  click('Next')
  fill('Tenant ID', tenantId)
  click('Next')
}

beforeEach(() => {
  vi.clearAllMocks()
  state.relay = { data: { available: true }, isPending: false, isError: false }
  state.create.mockResolvedValue(row())
  state.pack.mockResolvedValue(new Blob(['zip']))
})
afterEach(cleanup)

it('takes one thing a step, connects through webhooks, then points the bot at the endpoint and adds the app', async () => {
  const done = vi.fn()
  wizard(done)
  expect(screen.getByRole('link', { name: 'Bot management' })).toHaveAttribute('href', 'https://dev.teams.microsoft.com/tools/bots')
  expect(screen.getByLabelText('App name')).toHaveValue(agent.name)
  expect(screen.getByRole('switch', { name: 'Use webhooks (recommended)' })).toBeChecked()
  pasteCredentials()
  click('Paste the tenant ID')
  expect(screen.getByRole('link', { name: 'Microsoft Entra admin center' })).toHaveAttribute('href', 'https://entra.microsoft.com/')
  click('Next')
  expect(screen.getByRole('button', { name: /Set the endpoint/ })).toBeDisabled()
  click('Connect')
  await screen.findByRole('heading', { name: 'Set the endpoint' })
  expect(state.create).toHaveBeenCalledWith({ provider: 'teams', agentSlug: 'design', name: undefined, showToolCalls: false, sessionTimeout: expect.any(Number), config: {
    appId: APP_ID, tenantId: TENANT_ID, clientSecret: 'secret-value', deliveryMode: 'https',
  } })
  expect(screen.getByTestId('teams-messaging-endpoint')).toHaveValue(ENDPOINT)
  expect(screen.getByText('HTTPS endpoint', { selector: 'strong' })).toBeVisible()
  click('Next')
  click('Download app')
  await waitFor(() => expect(state.save).toHaveBeenCalledWith(expect.any(Blob), 'design-teams.zip'))
  expect(state.pack).toHaveBeenCalledWith(agent, APP_ID, agent.name, '1.0.0')
  expect(screen.getByRole('link', { name: 'Teams admin center' })).toBeVisible()
  expect(screen.queryByDisplayValue('secret-value')).toBeNull()
  click('Done')
  expect(done).toHaveBeenCalledWith('i1')
})

it('uses Socket mode without a relay, and hides the webhooks choice', async () => {
  state.relay.data = { available: false }
  wizard()
  expect(screen.queryByRole('switch', { name: /webhooks/ })).toBeNull()
  pasteCredentials()
  state.create.mockResolvedValue(row('socket'))
  click('Connect')
  await screen.findByRole('heading', { name: 'Turn on Socket mode' })
  expect(state.create.mock.calls[0][0].config.deliveryMode).toBe('socket')
  expect(screen.queryByTestId('teams-messaging-endpoint')).toBeNull()
  expect(screen.getByText('Socket mode', { selector: 'strong' })).toBeVisible()
  click('Next')
  click('Done')
  expect(state.navigate).toHaveBeenCalledWith({ to: '/agents/$slug/chat/$integrationId', params: { slug: 'design', integrationId: 'i1' } })
})

it.each([
  { status: 'loading', data: undefined, isPending: true, isError: false },
  { status: 'failed', data: undefined, isPending: false, isError: true },
  { status: 'failed with a previously available relay', data: { available: true }, isPending: false, isError: true },
])('uses Socket mode until the relay lookup succeeds when its status is $status', async ({ data, isPending, isError }) => {
  state.relay = { data, isPending, isError }
  wizard()
  expect(screen.queryByRole('switch', { name: /webhooks/ })).toBeNull()
  pasteCredentials()
  state.create.mockResolvedValue(row('socket'))
  click('Connect')
  await screen.findByRole('heading', { name: 'Turn on Socket mode' })
  expect(state.create.mock.calls[0][0].config.deliveryMode).toBe('socket')
})

it('uses Socket mode when webhooks are turned off', async () => {
  wizard()
  fireEvent.click(screen.getByRole('switch', { name: 'Use webhooks (recommended)' }))
  pasteCredentials()
  state.create.mockResolvedValue(row('socket'))
  click('Connect')
  await screen.findByRole('heading', { name: 'Turn on Socket mode' })
  expect(state.create.mock.calls[0][0].config.deliveryMode).toBe('socket')
})

it('sends invalid IDs back to their step and keeps rejected credentials editable', async () => {
  wizard()
  pasteCredentials({ tenantId: 'not-an-id' })
  click('Connect')
  expect(await screen.findByRole('alert')).toHaveTextContent('tenant ID')
  expect(screen.getByLabelText('Tenant ID')).toBeVisible()
  expect(state.create).not.toHaveBeenCalled()
  fill('Tenant ID', TENANT_ID)
  click('Next')
  state.create.mockRejectedValueOnce(new Error('Could not verify the client secret'))
  click('Connect')
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not verify the client secret')
  click('Paste the secret')
  expect(screen.getByLabelText('Client secret')).toHaveValue('secret-value')
})

it('updates the app version and rotates a secret from connection settings', async () => {
  render(<TeamsConnectionSettings integration={row()} />)
  expect(screen.getByTestId('teams-messaging-endpoint')).toHaveValue(ENDPOINT)
  fill('App version', '1.2')
  const download = screen.getByRole('button', { name: 'Download app' })
  expect(download).toBeDisabled()
  expect(screen.getByLabelText('App version')).toHaveAccessibleDescription('Use a version such as 1.0.0')
  fill('App version', '1.2.0')
  expect(download).toBeEnabled()
  fireEvent.click(download)
  await waitFor(() => expect(state.pack).toHaveBeenCalledWith(agent, APP_ID, agent.name, '1.2.0'))
  fireEvent.click(screen.getByText('Replace client secret'))
  fill('New client secret', 'new-value')
  fireEvent.click(screen.getByRole('button', { name: 'Save new secret' }))
  await waitFor(() => expect(screen.getByLabelText('New client secret')).toHaveValue(''))
  expect(state.update).toHaveBeenCalledWith({ id: 'i1', config: { clientSecret: 'new-value' } })
})
