// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { UsageTab } from './usage-tab'
import type { LlmProviderId } from '@shared/lib/config/settings'

const useSettingsMock = vi.fn()
const useModelSettingsMock = vi.fn()
const useUsageMock = vi.fn()
const refetchMock = vi.fn()
const authMock = vi.fn()
const billingMock = vi.fn()
const refreshBalance = vi.fn()

vi.mock('@renderer/hooks/use-platform-auth', () => ({
  usePlatformAuthStatus: () => authMock(),
}))

vi.mock('@renderer/hooks/use-billing-info', () => ({
  useBillingInfo: (...args: unknown[]) => billingMock(...args),
}))

vi.mock('@renderer/hooks/use-settings', () => ({
  useSettings: () => useSettingsMock(),
  useModelSettings: () => useModelSettingsMock(),
}))

vi.mock('@renderer/hooks/use-usage', () => ({
  useUsageData: (...args: unknown[]) => useUsageMock(...args),
}))

vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ isAuthMode: false, isAdmin: false }),
}))

describe('UsageTab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authMock.mockReturnValue({ data: { connected: false } })
    billingMock.mockReturnValue({ refetch: refreshBalance })
    useSettingsMock.mockReturnValue({ data: {} })
    useModelSettingsMock.mockImplementation(() => useSettingsMock())
    useUsageMock.mockReturnValue({
      data: { daily: [] },
      isLoading: false,
      isFetching: false,
      refetch: refetchMock,
    })
  })

  it('relies on the query lifecycle instead of forcing a second mount refetch', () => {
    useSettingsMock.mockReturnValue({ data: {} })

    render(<UsageTab />)

    expect(refetchMock).not.toHaveBeenCalled()
  })

  it('keeps the explicit Refresh action', () => {
    useSettingsMock.mockReturnValue({ data: {} })
    render(<UsageTab />)
    refetchMock.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    expect(refetchMock).toHaveBeenCalledOnce()
    expect(refreshBalance).not.toHaveBeenCalled()
  })

  describe('current Platform credits', () => {
    const auth = { connected: true, platformBaseUrl: 'https://example.com', orgId: 'one', role: 'owner' }
    const billing = {
      configured: true,
      seat: { balanceCents: 100, startingBalanceCents: 20_000 },
      subscription: { creditScope: 'seat', currentPeriodEnd: '2026-08-25T12:00:00Z' },
      orgPool: { poolBalanceCents: 3_000 },
    }
    const snapshot = { connected: true, billing }

    beforeEach(() => {
      authMock.mockReturnValue({ data: auth })
      billingMock.mockReturnValue({ data: snapshot, refetch: refreshBalance })
    })

    it('shows the actual allowance used, separate pool and scoped dashboard even without transcripts', () => {
      render(<UsageTab />)
      expect(billingMock).toHaveBeenCalledWith(true, { live: true })
      const credits = within(screen.getByRole('region', { name: 'Gamut Platform credits' }))
      expect(credits.getByText(/Seat credits · Period ends/)).toBeVisible()
      expect(credits.getByText('$199.00 of $200.00 used')).toBeVisible()
      expect(credits.getByText('$1.00 remaining')).toBeVisible()
      expect(credits.getByText('$30.00')).toBeVisible()
      expect(credits.getByRole('link', { name: 'View billing' })).toHaveAttribute('href',
        'https://example.com/dashboard/organizations/one?tab=billing')
      fireEvent.click(screen.getByRole('radio', { name: '30d' }))
      expect(credits.getByText('$199.00 of $200.00 used')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(refreshBalance).toHaveBeenCalledOnce()
      expect(refetchMock).toHaveBeenCalledOnce()
    })

    it('labels shared credits and keeps admin-only billing links off member screens', () => {
      authMock.mockReturnValue({ data: { ...auth, role: 'member' } })
      billingMock.mockReturnValue({ data: {
        connected: true,
        billing: { ...billing, subscription: { creditScope: 'org' } },
      } })
      render(<UsageTab />)
      expect(screen.getByText(/Team plan credits · Current billing period/)).toBeVisible()
      expect(screen.getByText('$199.00 of $200.00 used by your team')).toBeVisible()
      expect(screen.queryByRole('link', { name: 'View billing' })).not.toBeInTheDocument()
    })

    it('uses the billing verdict even when a balance remains', () => {
      billingMock.mockReturnValue({ data: {
        ...snapshot, billing: { ...billing, access: { allowed: false, reason: 'payment_overdue' } },
      } })
      render(<UsageTab />)
      expect(screen.getByText('$1.00 remaining')).toBeVisible()
      expect(screen.getByText('Platform billing is blocking new requests.')).toBeVisible()
    })

    it('rechecks the account on Refresh after a failed status request', () => {
      const retry = vi.fn()
      authMock.mockReturnValue({ data: auth, isError: true, refetch: retry })
      render(<UsageTab />)
      expect(screen.getByText(/Couldn’t check your Platform account balance/)).toBeVisible()
      expect(screen.queryByText('$1.00 remaining')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      expect(retry).toHaveBeenCalledOnce()
      expect(refreshBalance).not.toHaveBeenCalled()
    })

    it.each([null, { balanceCents: 500, startingBalanceCents: 0 }, { balanceCents: 101, startingBalanceCents: 100 }])(
      'does not infer spend from missing or adjusted allowances (%j)', (seat) => {
        billingMock.mockReturnValue({ data: { ...snapshot, billing: { ...billing, seat } } })
        render(<UsageTab />)
        expect(screen.getByText('$30.00')).toBeVisible()
        expect(screen.queryByText(/of .* used/)).not.toBeInTheDocument()
      },
    )

    it.each([
      { data: { ...snapshot, stale: true } },
      { data: snapshot, isError: true },
      { data: snapshot, isPaused: true },
      { data: { ...snapshot, connected: false } },
    ])('never describes stale credits as available (%#)', (query) => {
      billingMock.mockReturnValue(query)
      render(<UsageTab />)
      expect(screen.getByText(/Current balance unavailable/)).toBeVisible()
      expect(screen.queryByText('$1.00 remaining')).not.toBeInTheDocument()
      expect(screen.queryByText('$30.00')).not.toBeInTheDocument()
    })

    it('does not flash an old balance on reopen or after disconnect', () => {
      billingMock.mockReturnValue({ data: snapshot, isFetching: true, isFetchedAfterMount: false })
      const { rerender } = render(<UsageTab />)
      expect(screen.getByText(/Checking balance/)).toBeVisible()
      expect(screen.queryByText('$1.00 remaining')).not.toBeInTheDocument()
      authMock.mockReturnValue({ data: { connected: false } })
      billingMock.mockReturnValue({ data: snapshot })
      rerender(<UsageTab />)
      expect(screen.queryByText('Gamut Platform credits')).not.toBeInTheDocument()
    })
  })

  it('does not present failed or incomplete reads as zero usage', () => {
    useUsageMock.mockReturnValue({ isError: true })
    const { rerender } = render(<UsageTab />)
    expect(screen.getByText('Couldn’t refresh usage')).toBeVisible()
    expect(screen.queryByText('No usage in this period')).not.toBeInTheDocument()
    useUsageMock.mockReturnValue({ data: { usageIncomplete: true, daily: [] } })
    rerender(<UsageTab />)
    expect(screen.getByText(/Some sessions could not be read/)).toBeVisible()
    expect(screen.queryByText('No usage in this period')).not.toBeInTheDocument()
  })

  it('keeps token counts for unpriced usage without claiming a zero cost', () => {
    useUsageMock.mockReturnValue({ data: {
      priceMissing: true,
      daily: [{ date: '2026-08-10', totalCost: 0, totalTokens: 333,
        byModel: [{ model: 'unknown', cost: 0, totalTokens: 333, priceMissing: true }], byAgent: [] }],
    } })
    render(<UsageTab />)
    expect(screen.getByText(/without a known price/)).toBeVisible()
    expect(screen.getByText('Processed tokens').parentElement).toHaveTextContent('333')
    expect(screen.getByRole('heading', { name: 'Unavailable' })).toBeVisible()
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument()
  })

  it('shows token share and distinguishes free and unpriced models when there is no priced spend', () => {
    useUsageMock.mockReturnValue({ data: {
      priceMissing: true,
      daily: [{
        date: '2026-08-10', totalCost: 0, totalTokens: 500,
        byModel: [
          { model: 'unknown', cost: 0, totalTokens: 300, priceMissing: true },
          { model: 'free', cost: 0, totalTokens: 200 },
        ],
        byAgent: [],
      }],
    } })
    render(<UsageTab />)
    expect(screen.getByText('Token share')).toBeVisible()
    expect(screen.getByRole('button', { name: /unknown.*60\.0%.*Unpriced/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /free.*40\.0%.*\$0\.00/ })).toBeVisible()
  })

  it('distinguishes unpriced rows, sub-cent charges and free requests in the same report', () => {
    useUsageMock.mockReturnValue({ data: {
      priceMissing: true,
      daily: [{
        date: '2026-08-10', totalCost: 0.0009, totalTokens: 345,
        byModel: [
          { model: 'unknown', cost: 0, totalTokens: 333, priceMissing: true },
          { model: 'local', cost: 0, totalTokens: 2 },
          { model: 'muse-spark-1.3', cost: 0.0009, totalTokens: 10 },
        ],
        byAgent: [],
      }],
    } })
    render(<UsageTab />)
    expect(screen.getByText('Partial cost estimate')).toBeVisible()
    expect(screen.getByRole('heading', { name: '$0.0009' })).toBeVisible()
    expect(screen.getByRole('button', { name: /local.*\$0.00/ })).toBeVisible()
    expect(document.querySelector('[data-provider-icon="meta"]')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /unknown.*Unpriced/ }))
    expect(document.getElementById('usage-overview-heading')).toHaveTextContent('— / $0.0009')
    expect(screen.queryByRole('radio', { name: /cost/i })).not.toBeInTheDocument()
  })

  it('explains that deleted agents and sessions are excluded', () => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: 'anthropic' } })

    render(<UsageTab />)

    expect(screen.getByRole('alert')).toHaveTextContent(
      "These estimates only include agents and sessions that haven't been deleted",
    )
    expect(screen.getByRole('alert')).toHaveTextContent('actual usage and costs may be higher')
  })

  it.each(
    [
      ['anthropic', 'Anthropic API Console', 'https://platform.claude.com/usage'],
      ['openrouter', 'OpenRouter Activity dashboard', 'https://openrouter.ai/activity'],
      ['platform', 'Gamut Platform', 'https://platform.gamutagents.com'],
    ] satisfies Array<[LlmProviderId, string, string]>,
  )('links the %s provider to its definitive usage view', (provider, label, href) => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: provider } })

    render(<UsageTab />)

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href)
  })

  it('uses the selected connection for billing guidance when legacy settings differ', () => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: 'anthropic' } })
    useModelSettingsMock.mockReturnValue({ data: { llmProvider: 'openrouter' } })

    render(<UsageTab />)

    expect(screen.getByRole('link', { name: 'OpenRouter Activity dashboard' }))
      .toHaveAttribute('href', 'https://openrouter.ai/activity')
    expect(screen.queryByRole('link', { name: 'Anthropic API Console' })).not.toBeInTheDocument()
  })

  it('does not send subscription users to the legacy Anthropic API billing page', () => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: 'anthropic' } })
    useModelSettingsMock.mockReturnValue({ data: { llmProvider: 'claude-subscription' } })

    render(<UsageTab />)

    expect(screen.queryByRole('link', { name: 'Anthropic API Console' })).not.toBeInTheDocument()
  })

  it('falls back to provider billing guidance when there is no known dashboard', () => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: 'generic' } })

    render(<UsageTab />)

    expect(screen.getByRole('alert')).toHaveTextContent("check your provider's billing dashboard")
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('surfaces real summary metrics and switches the ranked breakdown', () => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: 'anthropic' } })
    useUsageMock.mockReturnValue({
      data: {
        daily: [{
          date: '2026-08-10',
          totalCost: 12,
          totalTokens: 1_500,
          byModel: [{ model: 'claude-sonnet-4-6', cost: 12, totalTokens: 1_500 }],
          byAgent: [{
            agentSlug: 'research',
            agentName: 'Research Agent',
            cost: 12,
            totalTokens: 1_500,
          }],
        }],
      },
      isLoading: false,
      isFetching: false,
      refetch: refetchMock,
    })

    render(<UsageTab />)

    expect(screen.getByRole('heading', { name: '$12.00' })).toBeInTheDocument()
    expect(screen.getAllByText('1.5K').length).toBeGreaterThan(0)
    expect(screen.getAllByText('claude-sonnet-4-6')).toHaveLength(2)
    expect(document.querySelector('[data-provider-icon="anthropic"]')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'Agent' }))

    expect(screen.getAllByText('Research Agent')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: 'Agent' })).toHaveAttribute('aria-checked', 'true')
  })

  it('switches the daily chart between cost and token views', () => {
    useSettingsMock.mockReturnValue({ data: {} })
    useUsageMock.mockReturnValue({
      data: {
        daily: [{
          date: '2026-08-10',
          totalCost: 1,
          totalTokens: 100,
          byModel: [{ model: 'test-model', cost: 1, totalTokens: 100 }],
          byAgent: [],
        }],
      },
      isLoading: false,
      isFetching: false,
      refetch: refetchMock,
    })

    render(<UsageTab />)
    const tokensButton = screen.getByRole('radio', { name: /tokens/i })

    fireEvent.click(tokensButton)

    expect(tokensButton).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: /cost/i })).toHaveAttribute('aria-checked', 'false')
  })

  it('isolates a selected series and compares its metrics with the overall totals', () => {
    useSettingsMock.mockReturnValue({ data: { llmProvider: 'anthropic' } })
    useUsageMock.mockReturnValue({
      data: {
        daily: [
          {
            date: '2026-08-09',
            totalCost: 14,
            totalTokens: 1_400,
            byModel: [
              { model: 'claude-sonnet-4-6', cost: 12, totalTokens: 1_200 },
              { model: 'gpt-5', cost: 2, totalTokens: 200 },
            ],
            byAgent: [],
          },
          {
            date: '2026-08-10',
            totalCost: 6,
            totalTokens: 600,
            byModel: [{ model: 'gpt-5', cost: 6, totalTokens: 600 }],
            byAgent: [],
          },
        ],
      },
      isLoading: false,
      isFetching: false,
      refetch: refetchMock,
    })

    render(<UsageTab />)

    const legendButton = screen.getByRole('button', { name: /^claude-sonnet-4-6$/ })
    const breakdownButton = screen.getByRole('button', { name: /claude-sonnet-4-6.*\$12\.00/ })
    const spendHeading = document.getElementById('usage-overview-heading')

    fireEvent.click(legendButton)

    expect(legendButton).toHaveAttribute('aria-pressed', 'true')
    expect(breakdownButton).toHaveAttribute('aria-pressed', 'true')
    expect(spendHeading).toHaveTextContent('$12.00 / $20.00')
    expect(screen.getByText('Processed tokens').parentElement).toHaveTextContent('1.2K / 2K')
    expect(screen.getByText('Active days').parentElement).toHaveTextContent('1 / 2')
    expect(screen.getByText('Peak estimated cost').parentElement).toHaveTextContent('$12.00 / $14.00')
    expect(screen.getByText('Models in view').parentElement).toHaveTextContent('1 / 2')

    fireEvent.click(breakdownButton)

    expect(legendButton).toHaveAttribute('aria-pressed', 'false')
    expect(spendHeading).toHaveTextContent('$20.00')
    expect(spendHeading).not.toHaveTextContent('/')

    fireEvent.click(breakdownButton)
    expect(breakdownButton).toHaveAttribute('aria-pressed', 'true')
  })

})
