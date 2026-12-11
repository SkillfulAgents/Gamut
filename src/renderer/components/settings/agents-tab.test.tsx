// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentBudget } from '@renderer/hooks/use-agent-budget'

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

const budgets: Record<string, AgentBudget> = {
  // The day limit has the smaller spend but the higher share: it is the tightest.
  sales: { spend: { day: 9.5, week: 50, '30d': 280 }, limits: { day: 10, '30d': 300 } },
  billing: { spend: { day: 0, week: 12, '30d': 61.3 }, limits: {} },
  legal: { spend: { day: 0, week: 0, '30d': 0 }, limits: {} },
}

vi.mock('@renderer/hooks/use-agent-budget', () => ({
  useAgentBudget: (slug: string) => ({ data: budgets[slug], isError: slug === 'broken' }),
  useUpdateAgentBudget: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: (slug: string) => ({ data: rosters[slug], isError: slug === 'broken' }) }))
vi.mock('@renderer/components/agents/agent-avatar/agent-avatar', () => ({ AgentAvatar: () => null }))
vi.mock('@renderer/components/agents/agent-share-popover', () => ({
  AgentSharePopover: ({ trigger }: { trigger: ReactNode }) => trigger,
}))
vi.mock('@renderer/lib/api', () => ({
  apiFetch: async () => Response.json(['sales', 'billing', 'legal', 'loading', 'broken'].map(slug => ({ slug, name: slug, avatar }))),
}))

import { AgentsTab } from './agents-tab'

afterEach(cleanup)

describe('AgentsTab', () => {
  it('counts the joined members in each live roster', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AgentsTab />
      </QueryClientProvider>,
    )
    expect(await screen.findByTestId('agent-members-sales')).toHaveTextContent('5 members')
    expect(within(screen.getByTestId('agent-members-billing')).getByText('No members')).toBeInTheDocument()
    expect(within(screen.getByTestId('agent-members-legal')).getByText('Invited, not joined yet')).toBeInTheDocument()
    expect(screen.getByTestId('agent-members-loading')).toBeEmptyDOMElement()
    expect(within(screen.getByTestId('agent-members-broken')).getByText('Could not load members')).toBeInTheDocument()
  })

  it('shows each budget as its tightest limit, or the 30-day spend when it has none', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AgentsTab />
      </QueryClientProvider>,
    )
    const sales = await screen.findByTestId('agent-budget-sales')
    expect(sales).toHaveTextContent('$9.50 of $10/day')
    expect(sales.querySelector('.bg-red-500')).not.toBeNull()
    expect(screen.getByTestId('agent-budget-billing')).toHaveTextContent('No limit · $61.30/30d')
    expect(screen.getByTestId('agent-budget-legal')).toHaveTextContent('No limit · $0.00/30d')
    expect(screen.getByTestId('agent-budget-loading')).toBeEmptyDOMElement()
    expect(screen.getByTestId('agent-budget-broken')).toHaveTextContent('Could not load budget')

    fireEvent.click(sales)
    const popover = await screen.findByTestId('agent-budget-popover-sales')
    expect(within(popover).getByTestId('home-budget-card')).toHaveTextContent('of $300/30d')
  })
})
