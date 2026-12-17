// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import type { AgentBudget } from '@renderer/hooks/use-agent-budget'
import { HomeBudget } from './home-budget'

const budget = vi.hoisted(() => ({ value: {} as { data?: AgentBudget; isError: boolean } }))
vi.mock('@renderer/hooks/use-agent-budget', async (original) => ({
  ...await original<typeof import('@renderer/hooks/use-agent-budget')>(),
  useAgentBudget: () => budget.value,
}))
const apiFetch = vi.hoisted(() => vi.fn())
const owner = { canAdminAgent: () => true, isAuthMode: true, isAdmin: false }
const user = vi.hoisted(() => ({ value: {} as { canAdminAgent: () => boolean; isAuthMode: boolean; isAdmin: boolean } }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => user.value }))
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({ data: { name: 'Sales Ops' } }) }))
vi.mock('@renderer/lib/api', () => ({ apiFetch }))

beforeAll(() => {
  // Radix Select scrolls the chosen option into view and tracks the pointer, neither of which jsdom has.
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.releasePointerCapture = vi.fn()
})
beforeEach(() => { user.value = owner })
afterEach(cleanup)

const renderCard = (ui: ReactElement) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>)
const noLimits = (spend: AgentBudget['spend']) => ({ data: { spend, limits: {} }, isError: false })

describe('HomeBudget', () => {
  it('names the agent in the limit dialog', async () => {
    budget.value = noLimits({ day: 1, week: 2, '30d': 3 })
    renderCard(<HomeBudget agentSlug="sales" />)
    fireEvent.click(screen.getByTestId('home-budget-add'))
    expect(within(await screen.findByTestId('home-budget-dialog')).getByText(/^Caps what Sales Ops spends/)).toBeTruthy()
  })

  it('shows a member the spend and meters with no way to change a limit', () => {
    user.value = { canAdminAgent: () => false, isAuthMode: true, isAdmin: false }
    budget.value = { data: { spend: { day: 9, week: 19, '30d': 120 }, limits: { day: 10 } }, isError: false }
    renderCard(<HomeBudget agentSlug="sales" />)
    expect(screen.getByTestId('home-budget-limit-day').textContent).toBe('$9.00of $10/day')
    expect(screen.getByTestId('home-budget-spend-week').textContent).toBe('$19.00last 7 days')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says so when the agent spent nothing in 30 days, with no rows', () => {
    budget.value = noLimits({ day: 0, week: 0, '30d': 0 })
    renderCard(<HomeBudget agentSlug="sales" />)
    expect(screen.getByText('No spend in the last 30 days')).toBeTruthy()
    expect(screen.queryByTestId('home-budget-spend-day')).toBeNull()
  })

  it('shows each window, and a sub-cent day as spend rather than $0.00', () => {
    budget.value = noLimits({ day: 0.0012, week: 86.1, '30d': 1312.8 })
    renderCard(<HomeBudget agentSlug="sales" />)
    expect(screen.getByTestId('home-budget-spend-day').textContent).toBe('$0.0012last day')
    expect(screen.getByTestId('home-budget-spend-week').textContent).toBe('$86.10last 7 days')
    expect(screen.getByTestId('home-budget-spend-30d').textContent).toBe('$1,312.80last 30 days')
  })

  it('reports a failed load only when there is no spend to show', () => {
    budget.value = { data: undefined, isError: true }
    const { rerender } = renderCard(<HomeBudget agentSlug="sales" />)
    expect(screen.getByText("Couldn't load spend")).toBeTruthy()

    budget.value = { ...noLimits({ day: 1, week: 2, '30d': 3 }), isError: true }
    rerender(<QueryClientProvider client={new QueryClient()}><HomeBudget agentSlug="sales" /></QueryClientProvider>)
    expect(screen.queryByText("Couldn't load spend")).toBeNull()
  })

  it('shows each limit as a meter over its spend, brand below 80%, amber near the limit and red at it, beside spend rows without one', () => {
    budget.value = { data: { spend: { day: 9, week: 19, '30d': 120 }, limits: { day: 10, week: 25, '30d': 100 } }, isError: false }
    renderCard(<HomeBudget agentSlug="sales" />)

    const day = screen.getByTestId('home-budget-limit-day')
    expect(day.textContent).toBe('$9.00of $10/day')
    expect(within(day).getByRole('meter').firstElementChild?.className).toContain('bg-amber-500')
    expect(within(screen.getByTestId('home-budget-limit-30d')).getByRole('meter').firstElementChild?.className).toContain('bg-red-500')
    const week = screen.getByTestId('home-budget-limit-week')
    expect(within(week).getByRole('meter').firstElementChild?.className).toContain('bg-brand')
  })

  it('beside a limit, a window without one keeps its spend row', () => {
    budget.value = { data: { spend: { day: 9, week: 19, '30d': 120 }, limits: { day: 10 } }, isError: false }
    renderCard(<HomeBudget agentSlug="sales" />)
    expect(screen.getByTestId('home-budget-spend-week').textContent).toBe('$19.00last 7 days')
  })

  it('add limit offers only the unused windows, longest first chosen', () => {
    budget.value = { data: { spend: { day: 1, week: 2, '30d': 3 }, limits: { day: 10 } }, isError: false }
    renderCard(<HomeBudget agentSlug="sales" />)

    fireEvent.click(screen.getByTestId('home-budget-add'))
    const windowPicker = within(screen.getByTestId('home-budget-dialog')).getAllByRole('combobox')[0]
    expect(windowPicker.textContent).toBe('Per 30 days')
    fireEvent.click(windowPicker)
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Per week', 'Per 30 days'])
  })

  it('a failed save keeps the dialog open with the error, and a custom amount is sent in whole cents', async () => {
    budget.value = noLimits({ day: 1, week: 2, '30d': 3 })
    apiFetch.mockResolvedValue(Response.json({ error: 'Settings changed while saving' }, { status: 409 }))
    renderCard(<HomeBudget agentSlug="sales" />)

    fireEvent.click(screen.getByTestId('home-budget-add'))
    const dialog = screen.getByTestId('home-budget-dialog')
    fireEvent.click(within(dialog).getAllByRole('combobox')[1])
    fireEvent.click(screen.getByRole('option', { name: 'Custom…' }))
    const field = within(dialog).getByRole('spinbutton')
    fireEvent.change(field, { target: { value: '12.345' } })
    fireEvent.blur(field)
    fireEvent.click(within(dialog).getByTestId('home-budget-save'))

    expect((await within(dialog).findByRole('alert')).textContent).toBe('Settings changed while saving')
    expect(screen.getByTestId('home-budget-dialog')).toBeTruthy()
    expect(apiFetch).toHaveBeenCalledWith('/api/agents/sales/budget', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ window: '30d', limitUsd: 12.35 }),
    }))
  })

  it.each([
    ['saving a new amount', 'home-budget-save', 50],
    ['removing the limit', 'home-budget-remove', null],
  ])('a successful edit closes the dialog: %s', async (_case, button, limitUsd) => {
    budget.value = { data: { spend: { day: 1, week: 2, '30d': 3 }, limits: { day: 10 } }, isError: false }
    apiFetch.mockResolvedValue(Response.json({ limits: {} }))
    renderCard(<HomeBudget agentSlug="sales" />)

    fireEvent.click(screen.getByTestId('home-budget-limit-day'))
    const dialog = screen.getByTestId('home-budget-dialog')
    if (limitUsd !== null) {
      fireEvent.click(within(dialog).getAllByRole('combobox')[1])
      fireEvent.click(screen.getByRole('option', { name: '$50' }))
    }
    fireEvent.click(within(dialog).getByTestId(button))

    await waitFor(() => expect(screen.queryByTestId('home-budget-dialog')).toBeNull())
    expect(apiFetch).toHaveBeenLastCalledWith('/api/agents/sales/budget', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ window: 'day', limitUsd }),
    }))
  })
})
