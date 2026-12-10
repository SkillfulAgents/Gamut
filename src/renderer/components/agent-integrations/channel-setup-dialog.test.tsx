// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { ChannelSetupDialog } from './channel-setup-dialog'
import type { IntegrationSetupProvider } from './setup-types'

const defer = vi.hoisted(() => vi.fn())
vi.mock('@renderer/hooks/use-finished-setup', () => ({ useSetChannelDeferred: () => ({ mutate: defer, isPending: false }) }))
vi.mock('./agent-integration-setup-dialog', async original => ({ ...await original(),
  AgentIntegrationSetupDialog: ({ provider }: { provider: IntegrationSetupProvider }) => <p>new {provider.label} setup</p> }))
const remove = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@renderer/hooks/use-agent-integrations', async original => ({ ...await original(), useDeleteAgentIntegration: () => ({ mutateAsync: remove, isPending: false }) }))

afterEach(cleanup)

const provider: IntegrationSetupProvider = {
  slug: 'slack', label: 'Slack', description: '', Setup: () => null, ConnectionSettings: () => <p>connection settings</p>,
}
const pending = { id: 'pending-slack', provider: 'slack', hasCredentials: false } as PublicAgentIntegration

it('saves a pending installation for later unless another installation already completes the channel', () => {
  const target = { provider, integrationId: pending.id }
  const view = render(<ChannelSetupDialog agentSlug="a" target={target} integrations={[pending]} onClose={vi.fn()} />)
  expect(screen.getByText('connection settings')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Set this up later' }))
  expect(defer).toHaveBeenCalledWith({ provider: 'slack', deferred: true }, expect.anything())
  const connected = { ...pending, id: 'connected-slack', hasCredentials: true }
  view.rerender(<ChannelSetupDialog agentSlug="a" target={target} integrations={[pending, connected]} onClose={vi.fn()} />)
  expect(screen.queryByRole('button', { name: 'Set this up later' })).toBeNull()
})

it('starts over: drops the unfinished installation and opens a new setup', async () => {
  const onClose = vi.fn()
  render(<ChannelSetupDialog agentSlug="a" target={{ provider, integrationId: pending.id }} integrations={[pending]} onClose={onClose} />)
  fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Start over' }))
  expect(await screen.findByText('new Slack setup')).toBeInTheDocument()
  expect(screen.queryByText('connection settings')).toBeNull()
  expect(remove).toHaveBeenCalledWith({ id: pending.id, agentSlug: undefined })
  expect(onClose).not.toHaveBeenCalled()
})
