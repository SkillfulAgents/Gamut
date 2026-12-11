// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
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
})
