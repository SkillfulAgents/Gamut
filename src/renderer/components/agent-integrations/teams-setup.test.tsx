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
  useAgentIntegrationSetup: () => ({ data: {}, isPending: false }),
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
  const content = () => <Dialog open><DialogContent><TeamsSetup agentSlug="design" onClose={vi.fn()} onIntegrationCreated={onIntegrationCreated} /></DialogContent></Dialog>
  const view = render(content())
  return () => view.rerender(content())
}
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
function enterCredentials(tenantId = TENANT_ID) {
  click('Next')
  fill('Directory (tenant) ID', tenantId)
  fill('Client secret value', 'secret-value')
}

beforeEach(() => {
  vi.clearAllMocks()
  state.relay = { data: { available: true }, isPending: false, isError: false }
  state.create.mockResolvedValue(row())
  state.pack.mockResolvedValue(new Blob(['zip']))
})
afterEach(cleanup)

it('downloads a per-agent package before saving and guides a directory-free installation through a relay', async () => {
  const done = vi.fn()
  const refresh = wizard(done)
  expect(screen.getByRole('link', { name: 'Tools → Bot management' })).toHaveAttribute('href', 'https://dev.teams.microsoft.com/tools/bots')
  expect(screen.queryByRole('button', { name: 'Download app package' })).toBeNull()
  expect(screen.getByLabelText('App name in Teams')).toHaveValue(agent.name)
  fill('Bot ID', APP_ID)
  click('Download app package')
  await waitFor(() => expect(state.save).toHaveBeenCalledWith(expect.any(Blob), 'design-teams.zip'))
  expect(state.pack).toHaveBeenCalledWith(agent, APP_ID, agent.name, '1.0.0')
  expect(state.create).not.toHaveBeenCalled()
  enterCredentials()
  const entra = screen.getByRole('link', { name: 'Microsoft Entra admin center' })
  const tenant = screen.getByLabelText('Directory (tenant) ID')
  const portal = screen.getByRole('link', { name: 'Teams Developer Portal' })
  expect(entra).toHaveAttribute('href', 'https://entra.microsoft.com/')
  expect(portal).toHaveAttribute('href', `https://dev.teams.microsoft.com/tools/bots/${APP_ID}`)
  expect(entra).toAppearBefore(tenant)
  expect(tenant).toAppearBefore(portal)
  expect(portal).toAppearBefore(screen.getByLabelText('Client secret value'))
  click('Next')
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeEnabled()
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeChecked()
  expect(screen.getByText(/generate this bot’s public messaging endpoint/i)).toBeVisible()
  click('Save and continue')
  await screen.findByText('Credentials saved for Design Agent.')
  expect(screen.getByRole('link', { name: 'Bot management' })).toHaveAttribute('href', 'https://dev.teams.microsoft.com/tools/bots')
  expect(state.create).toHaveBeenCalledWith({ provider: 'teams', agentSlug: 'design', name: undefined, config: {
    appId: APP_ID, tenantId: TENANT_ID, clientSecret: 'secret-value', deliveryMode: 'https',
  } })
  expect(screen.getByTestId('teams-messaging-endpoint')).toHaveTextContent(ENDPOINT)
  state.relay.data = { available: false }
  refresh()
  click('Choose delivery')
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeChecked()
  expect(screen.getByRole('radio', { name: /Socket mode/ })).toBeDisabled()
  click('Next')
  click('Next')
  const uploadStep = screen.getByText('Upload a custom app').closest('li')
  expect(uploadStep?.nextElementSibling).toHaveTextContent(/click Add below your agent’s name/)
  fireEvent.click(screen.getByText('Installing through a Teams admin'))
  expect(screen.getByRole('link', { name: 'Teams admin center' })).toBeVisible()
  expect(screen.getByText('Apps → Built for your org')).toBeVisible()
  expect(screen.queryByDisplayValue('secret-value')).toBeNull()
  expect(done).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(done).toHaveBeenCalledWith('i1')
})

it('requires the shared relay for HTTPS and offers native socket setup when it is unavailable', async () => {
  state.relay.data = { available: false }
  wizard()
  fill('Bot ID', APP_ID)
  enterCredentials()
  click('Next')
  const https = screen.getByRole('radio', { name: 'HTTPS endpoint' })
  expect(https).toBeDisabled()
  expect(https).toHaveAccessibleDescription(/webhook relay/i)
  fireEvent.click(https)
  expect(screen.getByRole('radio', { name: /Socket mode/ })).toBeChecked()
  expect(screen.getByRole('button', { name: 'Save and continue' })).toBeEnabled()
  state.create.mockResolvedValue(row('socket'))
  expect(screen.queryByTestId('teams-messaging-endpoint')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
  await screen.findByRole('heading', { name: 'Configure the bot' })
  expect(state.create.mock.calls[0][0].config.deliveryMode).toBe('socket')
  expect(screen.queryByTestId('teams-messaging-endpoint')).toBeNull()
  expect(screen.getByText('Socket mode', { selector: 'strong' })).toBeVisible()
  click('Next')
  fireEvent.click(screen.getByRole('button', { name: 'Done' }))
  expect(state.navigate).toHaveBeenCalledWith({ to: '/agents/$slug/chat/$integrationId', params: { slug: 'design', integrationId: 'i1' } })
})

it.each([
  { status: 'loading', data: undefined, isPending: true, isError: false },
  { status: 'failed', data: undefined, isPending: false, isError: true },
  { status: 'failed with a previously available relay', data: { available: true }, isPending: false, isError: true },
])('offers socket mode until the relay lookup succeeds when its status is $status', ({ data, isPending, isError }) => {
  state.relay = { data, isPending, isError }
  const refresh = wizard()
  click('Choose delivery')
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeDisabled()
  expect(screen.getByRole('radio', { name: /Socket mode/ })).toBeChecked()
  expect(screen.getByRole('button', { name: 'Save and continue' })).toBeEnabled()

  state.relay = { data: { available: true }, isPending: false, isError: false }
  refresh()
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeEnabled()
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeChecked()
})

it('switches an unsaved HTTPS choice to socket mode when the relay disconnects', async () => {
  const refresh = wizard()
  fill('Bot ID', APP_ID)
  enterCredentials()
  click('Next')
  fireEvent.click(screen.getByRole('radio', { name: /Socket mode/ }))
  fireEvent.click(screen.getByRole('radio', { name: 'HTTPS endpoint' }))
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeChecked()

  state.relay.data = { available: false }
  refresh()
  expect(screen.getByRole('radio', { name: 'HTTPS endpoint' })).toBeDisabled()
  expect(screen.getByRole('radio', { name: /Socket mode/ })).toBeChecked()
  state.create.mockResolvedValue(row('socket'))
  click('Save and continue')
  await screen.findByRole('heading', { name: 'Configure the bot' })
  expect(state.create.mock.calls[0][0].config.deliveryMode).toBe('socket')
})

it('keeps invalid or rejected credentials editable', async () => {
  wizard()
  click('Enter credentials')
  expect(screen.getByRole('link', { name: 'Teams Developer Portal' })).toHaveAttribute('href', 'https://dev.teams.microsoft.com/tools/bots')
  click('Create the bot')
  fill('Bot ID', APP_ID)
  enterCredentials('not-an-id')
  click('Choose delivery')
  click('Save and continue')
  expect(await screen.findByRole('alert')).toHaveTextContent('UUIDs')
  expect(state.create).not.toHaveBeenCalled()
  fill('Directory (tenant) ID', TENANT_ID)
  click('Next')
  state.create.mockRejectedValueOnce(new Error('Could not verify the client secret'))
  fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not verify the client secret')
  click('Enter credentials')
  expect(screen.getByLabelText('Client secret value')).toHaveValue('secret-value')
})

it('leaves package and credential management to the directory for a provisioned agent', () => {
  render(<TeamsConnectionSettings integration={{ ...row(), provisionedApp: {
    directoryId: 'directory', name: 'Test agent', iconSet: true, installed: true, installMode: 'external', publicationStatus: 'published',
  } }} />)
  expect(screen.queryByRole('button', { name: 'Download app package' })).not.toBeInTheDocument()
  expect(screen.queryByLabelText('New client secret value')).not.toBeInTheDocument()
})

it('can resume installation, update a ZIP version and rotate a secret from connection settings', async () => {
  render(<TeamsConnectionSettings integration={row()} />)
  expect(screen.getByTestId('teams-messaging-endpoint')).toHaveTextContent(ENDPOINT)
  fill('Package version', '1.2')
  const download = screen.getByRole('button', { name: 'Download app package' })
  expect(download).toBeDisabled()
  expect(screen.getByLabelText('Package version')).toHaveAccessibleDescription('Use a version such as 1.0.0')
  fill('Package version', '1.2.0')
  expect(download).toBeEnabled()
  fireEvent.click(download)
  await waitFor(() => expect(state.pack).toHaveBeenCalledWith(agent, APP_ID, agent.name, '1.2.0'))
  fireEvent.click(screen.getByText('Replace client secret'))
  fill('New client secret value', 'new-value')
  fireEvent.click(screen.getByRole('button', { name: 'Save new secret' }))
  await waitFor(() => expect(screen.getByLabelText('New client secret value')).toHaveValue(''))
  expect(state.update).toHaveBeenCalledWith({ id: 'i1', config: { clientSecret: 'new-value' } })
})
