// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const member = (id: string, role: string, invited?: true) => ({ id, name: id, email: `${id}@acme.test`, image: null, role, invited })
const avatar = { color: 'tonal-blue', shape: 'circle' }
const rosters: Record<string, unknown[]> = {
  sales: [
    member('vic', 'viewer'), member('ada', 'user'), member('pending', 'owner', true),
    member('ola', 'owner'), member('uma', 'user'), member('val', 'viewer'),
  ],
  billing: [],
  legal: [member('pending', 'owner', true)],
}

vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: (slug: string) => ({ data: rosters[slug], isError: slug === 'broken' }) }))
vi.mock('@renderer/components/agents/agent-avatar/agent-avatar', () => ({ AgentAvatar: () => null }))
vi.mock('@renderer/components/agents/agent-share-popover', () => ({
  AgentSharePopover: ({ trigger }: { trigger: ReactNode }) => trigger,
}))
const { mockApiFetch, mockDeleteAgent } = vi.hoisted(() => ({ mockApiFetch: vi.fn(), mockDeleteAgent: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mockApiFetch }))
vi.mock('@renderer/hooks/use-agents', () => ({
  useDeleteAgent: () => ({ mutateAsync: mockDeleteAgent }),
  useRouteAgentId: () => undefined,
}))

let slugs: string[] = []

import { AgentsTab } from './agents-tab'

beforeEach(() => {
  slugs = ['sales', 'billing', 'legal', 'loading', 'broken']
  mockApiFetch.mockReset().mockImplementation(async () => Response.json(slugs.map(slug => ({ slug, name: slug, avatar }))))
  mockDeleteAgent.mockReset()
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const renderTab = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AgentsTab />
  </QueryClientProvider>,
)

describe('AgentsTab', () => {
  it('counts the joined members in each live roster', async () => {
    renderTab()
    expect(await screen.findByTestId('agent-members-sales')).toHaveTextContent('5 members')
    expect(within(screen.getByTestId('agent-members-billing')).getByText('No members')).toBeInTheDocument()
    expect(within(screen.getByTestId('agent-members-legal')).getByText('Invited, not joined yet')).toBeInTheDocument()
    expect(screen.getByTestId('agent-members-loading')).toBeEmptyDOMElement()
    expect(within(screen.getByTestId('agent-members-broken')).getByText('Could not load members')).toBeInTheDocument()
  })

  it('deletes an agent with no members from its row and drops it from the list', async () => {
    mockDeleteAgent.mockImplementation(async (slug: string) => { slugs = slugs.filter(s => s !== slug) })
    renderTab()
    fireEvent.click(await screen.findByTestId('agent-delete-billing'))
    expect(screen.getByRole('heading', { name: 'Delete billing?' })).toBeInTheDocument()

    const handle = screen.getByTestId('confirm-delete-agent-button')
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 0 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 0 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 400 })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 400 })
    await act(async () => {})

    expect(mockDeleteAgent).toHaveBeenCalledWith('billing')
    await vi.waitFor(() => expect(screen.queryByTestId('agent-row-billing')).not.toBeInTheDocument())
    expect(screen.getByTestId('agent-row-sales')).toBeInTheDocument()
  })
})
