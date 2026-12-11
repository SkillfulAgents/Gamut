// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { HomeBudget } from './home-budget'

const budget = vi.hoisted(() => ({ value: {} as { data?: { spend: Record<'day' | 'week' | '30d', number> }; isError: boolean } }))
vi.mock('@renderer/hooks/use-agent-budget', () => ({ useAgentBudget: () => budget.value }))

describe('HomeBudget', () => {
  it('says so when the agent spent nothing in 30 days, with no rows', () => {
    budget.value = { data: { spend: { day: 0, week: 0, '30d': 0 } }, isError: false }
    render(<HomeBudget agentSlug="sales" />)
    expect(screen.getByText('No spend in the last 30 days')).toBeTruthy()
    expect(screen.queryByTestId('home-budget-spend-day')).toBeNull()
  })

  it('shows each window, and a sub-cent day as spend rather than $0.00', () => {
    budget.value = { data: { spend: { day: 0.0012, week: 86.1, '30d': 1312.8 } }, isError: false }
    render(<HomeBudget agentSlug="sales" />)
    expect(screen.getByTestId('home-budget-spend-day').textContent).toBe('$0.0012last day')
    expect(screen.getByTestId('home-budget-spend-week').textContent).toBe('$86.10last 7 days')
    expect(screen.getByTestId('home-budget-spend-30d').textContent).toBe('$1,312.80last 30 days')
  })

  it('reports a failed load only when there is no spend to show', () => {
    budget.value = { data: undefined, isError: true }
    const { rerender } = render(<HomeBudget agentSlug="sales" />)
    expect(screen.getByText("Couldn't load spend")).toBeTruthy()

    budget.value = { data: { spend: { day: 1, week: 2, '30d': 3 } }, isError: true }
    rerender(<HomeBudget agentSlug="sales" />)
    expect(screen.queryByText("Couldn't load spend")).toBeNull()
  })
})
