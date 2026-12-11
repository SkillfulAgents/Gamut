// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboundOperationPolicy, InboundPolicyCaller } from '@shared/lib/types/inbound-x-agent-policies-schema'
import { InboundPermissions } from './inbound-permissions'

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  /** The agents the viewer is a User of; null = every agent. */
  uses: null as string[] | null,
}))

vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.apiFetch }))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({
    isAuthMode: true,
    rolesReady: true,
    canAccessAgent: () => true,
    canUseAgent: (slug: string) => mocks.uses === null || mocks.uses.includes(slug),
  }),
}))

const URL = '/api/agents/target/inbound-x-agent-policies'

function op(decision: InboundOperationPolicy['decision'], inherited: InboundOperationPolicy['inherited'], effective: InboundOperationPolicy['effective'], inheritedEffective = effective): InboundOperationPolicy {
  return { decision, inherited, effective, inheritedEffective }
}

function caller(slug: string, invoke: InboundOperationPolicy, read = op('default', 'review', 'review')): InboundPolicyCaller {
  return { slug, displaySlug: `${slug}-x1`, name: slug[0].toUpperCase() + slug.slice(1), avatar: null, canAccess: true, read, invoke }
}

let callers: InboundPolicyCaller[]
let patchStatus: number

function patches() {
  return mocks.apiFetch.mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(String(init.body)))
}

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <InboundPermissions agentSlug="target" />
    </QueryClientProvider>,
  )
}

describe('InboundPermissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.uses = null
    patchStatus = 200
    callers = [
      // Allowed in by name, though its owners have no role here.
      caller('named', op('allow', 'review', 'allow', 'review'), op('default', 'review', 'no-access')),
      // Connected only through its allow for all agents.
      caller('everyone', op('default', 'allow', 'allow')),
      // Allowed for all agents, but its owners have no access here: it asks.
      caller('stranger', op('default', 'allow', 'review')),
      caller('shut', op('block', 'review', 'block', 'review')),
    ]
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === URL && !init?.method) return { ok: true, json: async () => ({ callers }) }
      if (url === URL && init?.method === 'PATCH') {
        return patchStatus === 200
          ? { ok: true, json: async () => ({ ok: true }) }
          : { ok: false, json: async () => ({ error: 'Only a User or Owner of both agents can let this agent in further.' }) }
      }
      throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`)
    })
  })

  it('sorts callers by what a call gets today, and says why one asks', async () => {
    renderTab()
    expect(await screen.findByTestId('inbound-connect-switch-named')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('inbound-connect-switch-everyone')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('inbound-connect-switch-stranger')).toHaveAttribute('aria-checked', 'false')
    expect(within(screen.getByTestId('inbound-policy-row-stranger')).getByText(/its owners have no access to this one, so it asks/)).toBeInTheDocument()
    expect(within(screen.getByTestId('inbound-policy-row-shut')).getByText('Blocked')).toBeInTheDocument()
  })

  it('connects with an allow naming this agent', async () => {
    renderTab()
    fireEvent.click(await screen.findByTestId('inbound-connect-switch-stranger'))
    await waitFor(() => expect(patches()).toEqual([{ callerSlug: 'stranger', operation: 'invoke', decision: 'allow' }]))
  })

  it('disconnects by removing the allow, or with Review when its setting for all agents would keep it connected', async () => {
    renderTab()
    fireEvent.click(await screen.findByTestId('inbound-connect-switch-named'))
    fireEvent.click(screen.getByTestId('inbound-connect-switch-everyone'))
    await waitFor(() => expect(patches()).toEqual([
      { callerSlug: 'named', operation: 'invoke', decision: 'default' },
      { callerSlug: 'everyone', operation: 'invoke', decision: 'review' },
    ]))
  })

  it('lets a User of this agent alone narrow a caller but not let it in further', async () => {
    mocks.uses = ['target']
    renderTab()
    expect(await screen.findByTestId('inbound-connect-switch-named')).not.toBeDisabled()
    expect(screen.getByTestId('inbound-connect-switch-stranger')).toBeDisabled()
    expect(within(screen.getByTestId('inbound-policy-row-stranger')).getByText('You need User access to Stranger to let it in further.')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('inbound-permissions-trigger-shut'))
    const popover = await screen.findByTestId('inbound-permissions-popover-shut')
    const [, sendDropdown] = within(popover).getAllByTestId('policy-dropdown-trigger')
    fireEvent.click(sendDropdown)
    expect(await screen.findByTestId('policy-menu-allow')).toBeDisabled()
    expect(screen.getByTestId('policy-menu-default')).toBeDisabled()
    fireEvent.click(screen.getByTestId('policy-menu-review'))
    await waitFor(() => expect(patches()).toEqual([{ callerSlug: 'shut', operation: 'invoke', decision: 'review' }]))
  })

  it('changes nothing for someone who only views this agent', async () => {
    mocks.uses = []
    renderTab()
    expect(await screen.findByText('You need User access to this agent to change who can call it.')).toBeInTheDocument()
    for (const slug of ['named', 'everyone', 'stranger', 'shut']) {
      expect(screen.getByTestId(`inbound-connect-switch-${slug}`)).toBeDisabled()
    }
  })

  it('says when reading is refused before any policy', async () => {
    renderTab()
    fireEvent.click(await screen.findByTestId('inbound-permissions-trigger-named'))
    expect(await screen.findByTestId('inbound-read-no-access-named')).toHaveTextContent('no owner of Named can view this agent')
  })

  it('puts a refused change back and shows why', async () => {
    patchStatus = 403
    renderTab()
    fireEvent.click(await screen.findByTestId('inbound-connect-switch-stranger'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Only a User or Owner of both agents can let this agent in further.')
    await waitFor(() => expect(screen.getByTestId('inbound-connect-switch-stranger')).toHaveAttribute('aria-checked', 'false'))
  })
})
