// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { DEFAULT_SESSION_TIMEOUT_HOURS } from '@shared/lib/agent-integrations/public'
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
  const refresh = wizard(done)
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
  expect(state.create).toHaveBeenCalledWith({ provider: 'teams', agentSlug: 'design', name: undefined, showToolCalls: false, sessionTimeout: DEFAULT_SESSION_TIMEOUT_HOURS, config: {
    appId: APP_ID, tenantId: TENANT_ID, clientSecret: 'secret-value', deliveryMode: 'https',
  } })
  expect(screen.getByTestId('teams-messaging-endpoint')).toHaveValue(ENDPOINT)
  state.relay.data = { available: false }
  refresh()
  expect(screen.getByRole('heading', { name: 'Set the endpoint' })).toBeVisible()
  expect(screen.getByRole('link', { name: 'Bot management' })).toHaveAttribute('href', `https://dev.teams.microsoft.com/tools/bots/${APP_ID}`)
  click('Create the bot')
  expect(screen.getByRole('switch', { name: /Use webhooks/ })).toBeChecked()
  expect(screen.getByRole('switch', { name: /Use webhooks/ })).toBeDisabled()
  click('Review settings')
  expect(screen.getByRole('switch', { name: 'Show tool calls in chat' })).toBeDisabled()
  click('Next')
  click('Next')
  click('Download app')
  await waitFor(() => expect(state.save).toHaveBeenCalledWith(expect.any(Blob), 'design-teams.zip'))
  expect(state.pack).toHaveBeenCalledWith(agent, APP_ID, agent.name, '1.0.0')
  expect(screen.getByRole('link', { name: 'Teams' })).toHaveAttribute('href', 'https://teams.microsoft.com/')
  fireEvent.click(screen.getByText('Installing through a Teams admin'))
  expect(screen.getByRole('link', { name: 'Teams admin center' })).toBeVisible()
  expect(screen.getByText('Built for your org', { selector: 'strong' })).toBeVisible()
  expect(screen.queryByDisplayValue('secret-value')).toBeNull()
  click('Done')
  expect(done).toHaveBeenCalledWith('i1')
})

it('downloads an app before connecting and links to its bot’s Client secrets', async () => {
  wizard()
  fill('App name', 'Design helper')
  click('Next')
  fill('Bot ID', 'not-an-id')
  expect(screen.queryByRole('button', { name: 'Download app' })).toBeNull()
  fill('Bot ID', ` ${APP_ID.toUpperCase()} `)
  click('Download app')
  await waitFor(() => expect(state.save).toHaveBeenCalledWith(expect.any(Blob), 'design-teams.zip'))
  expect(state.pack).toHaveBeenCalledWith(agent, APP_ID, 'Design helper', '1.0.0')
  expect(state.create).not.toHaveBeenCalled()
  click('Next')
  expect(screen.getByRole('link', { name: 'Teams Developer Portal' })).toHaveAttribute('href', `https://dev.teams.microsoft.com/tools/bots/${APP_ID}`)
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
  click('Next')
  click('Done')
  expect(state.navigate).toHaveBeenCalledWith({ to: '/agents/$slug/chat/$integrationId', params: { slug: 'design', integrationId: 'i1' } })
})

it('rechecks relay availability at connect and saves the selected behavior', async () => {
  // Radix scrolls the selected option into view when the menu opens.
  Element.prototype.scrollIntoView = vi.fn()
  const refresh = wizard()
  pasteCredentials()
  fireEvent.click(screen.getByRole('switch', { name: 'Show tool calls in chat' }))
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Start new conversation after inactivity' }), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('option', { name: 'Never' }))
  state.relay.data = { available: false }
  refresh()
  expect(screen.getByText(/without a connected webhook relay/i)).toBeVisible()
  state.create.mockResolvedValue(row('socket'))
  click('Connect')
  await screen.findByRole('heading', { name: 'Turn on Socket mode' })
  expect(state.create).toHaveBeenCalledWith(expect.objectContaining({
    config: expect.objectContaining({ deliveryMode: 'socket' }), showToolCalls: true, sessionTimeout: null,
  }))
  state.relay.data = { available: true }
  refresh()
  click('Create the bot')
  expect(screen.getByRole('switch', { name: /Use webhooks/ })).not.toBeChecked()
  expect(screen.getByRole('switch', { name: /Use webhooks/ })).toBeDisabled()
})

it('returns to each missing credential even when Review settings was opened directly', async () => {
  wizard()
  click('Review settings')
  click('Connect')
  expect(await screen.findByRole('alert')).toHaveTextContent('Bot ID')
  expect(screen.getByLabelText('Bot ID')).toBeVisible()
  fill('Bot ID', APP_ID)
  click('Review settings')
  click('Connect')
  expect(await screen.findByRole('alert')).toHaveTextContent('client secret')
  expect(screen.getByLabelText('Client secret')).toBeVisible()
  fill('Client secret', 'secret-value')
  click('Review settings')
  click('Connect')
  expect(await screen.findByRole('alert')).toHaveTextContent('tenant ID')
  expect(screen.getByLabelText('Tenant ID')).toBeVisible()
  expect(state.create).not.toHaveBeenCalled()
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

it('leaves package and credential management to the directory for a provisioned agent', () => {
  render(<TeamsConnectionSettings integration={{ ...row(), provisionedApp: {
    directoryId: 'directory', name: 'Test agent', iconSet: true, installed: true, installMode: 'external', publicationStatus: 'published',
  } }} />)
  expect(screen.queryByRole('button', { name: 'Download app' })).not.toBeInTheDocument()
  expect(screen.queryByLabelText('New client secret')).not.toBeInTheDocument()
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

it.each(['https', 'socket'] as const)('resumes %s bot configuration and app installation from connection settings', async delivery => {
  render(<TeamsConnectionSettings integration={row(delivery)} />)
  fireEvent.click(screen.getByText('Installation instructions'))
  expect(await screen.findByRole('link', { name: 'Bot management' })).toHaveAttribute('href', `https://dev.teams.microsoft.com/tools/bots/${APP_ID}`)
  expect(screen.getByRole('link', { name: 'Teams' })).toHaveAttribute('href', 'https://teams.microsoft.com/')
  fireEvent.click(screen.getByText('Chats, channels, and files'))
  expect(screen.getByText(/@mention the agent in each shared message or reply/i)).toBeVisible()
  expect(state.create).not.toHaveBeenCalled()
})
