// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

Element.prototype.scrollIntoView = vi.fn()
Element.prototype.hasPointerCapture = vi.fn(() => false)
Element.prototype.releasePointerCapture = vi.fn()

const useSettingsMock = vi.fn()
const useUpdateSettingsMock = vi.fn()
const mutateMock = vi.fn()
const platformAuthMock = vi.fn()

vi.mock('@renderer/hooks/use-settings', () => ({
  useSettings: () => useSettingsMock(),
  useUpdateSettings: () => useUpdateSettingsMock(),
}))

vi.mock('@renderer/hooks/use-platform-auth', () => ({
  usePlatformAuthStatus: () => platformAuthMock(),
}))

vi.mock('./provider-api-key-input', () => ({
  ProviderApiKeyInput: ({ layout, label, showNotConfiguredAlert = true }: {
    layout?: 'stacked' | 'rows'
    label: string
    showNotConfiguredAlert?: boolean
  }) => (
    <div data-testid="api-key-input" data-layout={layout ?? 'stacked'}>
      {label}
      {showNotConfiguredAlert && ' (not configured alert)'}
    </div>
  ),
}))

import { WebTab } from './web-tab'

function setup(options?: {
  webProvider?: string
  webProviderIsDefault?: boolean
  webAllowedSites?: string[]
  webBlockedSites?: string[]
  connected?: boolean
}) {
  useSettingsMock.mockReturnValue({
    isLoading: false,
    data: {
      webProvider: options?.webProvider ?? 'platform',
      webProviderIsDefault: options?.webProviderIsDefault ?? true,
      webAllowedSites: options?.webAllowedSites,
      webBlockedSites: options?.webBlockedSites,
    },
  })
  platformAuthMock.mockReturnValue({ data: { connected: options?.connected ?? false } })
}

describe('WebTab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useUpdateSettingsMock.mockReturnValue({ mutate: mutateMock })
  })

  it('shows saved rules and saves edits and removals together', async () => {
    setup({ webAllowedSites: ['example.com', '*.example.com'], webBlockedSites: ['ads.example.com'] })
    const user = userEvent.setup()
    render(<WebTab />)

    const allowed = screen.getByRole('textbox', { name: 'Allowed sites' })
    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    expect(allowed).toHaveValue('example.com\n*.example.com')
    expect(blocked).toHaveValue('ads.example.com')
    await user.clear(allowed)
    await user.type(allowed, 'docs.example.org{Enter}*.docs.example.org')
    await user.clear(blocked)
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))

    expect(mutateMock).toHaveBeenCalledWith({
      webAllowedSites: ['docs.example.org', '*.docs.example.org'],
      webBlockedSites: [],
    })
  })

  it('keeps an unsaved edit across a settings refresh and only patches the edited list', async () => {
    setup()
    const user = userEvent.setup()
    const { rerender } = render(<WebTab />)
    const allowed = screen.getByRole('textbox', { name: 'Allowed sites' })
    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    expect(blocked).toHaveValue('')
    await user.type(allowed, '{Enter}')
    await user.type(blocked, 'ads.example.org')

    setup({ webAllowedSites: ['example.org'] })
    rerender(<WebTab />)
    expect(allowed).toHaveValue('example.org')
    expect(blocked).toHaveValue('ads.example.org')
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))

    expect(mutateMock).toHaveBeenCalledWith({ webBlockedSites: ['ads.example.org'] })
  })

  it.each(['https://example.org/path', '127.1'])('rejects a rule that cannot match a result hostname: %s', async (rule) => {
    setup()
    const user = userEvent.setup()
    render(<WebTab />)

    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    await user.type(blocked, rule)
    await user.click(screen.getByRole('button', { name: 'Save site rules' }))

    expect(mutateMock).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(rule)
    expect(blocked).toHaveValue(rule)
  })

  it('preserves a failed edit for retry and picks up later changes after a successful save', async () => {
    setup()
    const user = userEvent.setup()
    const { rerender } = render(<WebTab />)
    const blocked = screen.getByRole('textbox', { name: 'Blocked sites' })
    const save = screen.getByRole('button', { name: 'Save site rules' })
    await user.type(blocked, 'ads.example.org')
    await user.click(save)

    useUpdateSettingsMock.mockReturnValue({ mutate: mutateMock, isError: true, error: { error: 'Connection lost' } })
    rerender(<WebTab />)
    expect(screen.getByRole('alert')).toHaveTextContent('Connection lost')
    expect(blocked).toHaveValue('ads.example.org')
    await user.click(save)
    expect(mutateMock).toHaveBeenCalledTimes(2)
    expect(mutateMock).toHaveBeenLastCalledWith({ webBlockedSites: ['ads.example.org'] })

    useUpdateSettingsMock.mockReturnValue({ mutate: mutateMock, isSuccess: true })
    setup({ webBlockedSites: ['ads.example.org'] })
    rerender(<WebTab />)
    expect(screen.getByRole('status')).toHaveTextContent('Saved')
    expect(save).toBeDisabled()

    setup({ webBlockedSites: ['new.example.org'] })
    rerender(<WebTab />)
    expect(blocked).toHaveValue('new.example.org')
  })

  it('selects Parallel without asking for a key or a Gamut account', async () => {
    setup({ webProvider: 'parallel', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Parallel/i })
    expect(card).toBeChecked()
    expect(screen.getByText(/searches and the URLs they read are sent to Parallel/)).toBeInTheDocument()
    expect(screen.queryByTestId('api-key-input')).not.toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'parallel' })
  })

  it('selects You.com without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'youcom', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /You\.com/i })
    expect(card).toBeChecked()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'youcom' })
  })

  it('offers Exa without a key, and does not warn that none is configured', () => {
    setup({ webProvider: 'exa', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    expect(screen.getByText(/No key needed up to Exa’s free limit/)).toBeInTheDocument()
    expect(screen.getByTestId('api-key-input')).toHaveTextContent(/^Exa API Key \(optional\)$/)
  })

  it('selects Tavily without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'tavily', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Tavily/i })
    expect(card).toBeChecked()
    expect(screen.getByText(/searches and the URLs they read are sent to Tavily/)).toBeInTheDocument()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'tavily' })
  })

  it('selects Firecrawl without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'firecrawl', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Firecrawl/i })
    expect(card).toBeChecked()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'firecrawl' })
  })

  it('selects Keenable without a Gamut account and shows an optional key field', async () => {
    setup({ webProvider: 'keenable', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    const card = screen.getByRole('radio', { name: /Keenable/i })
    expect(card).toBeChecked()
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    await userEvent.click(card)
    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'keenable' })
  })

  it('marks "(default)" on the selected card only when isDefault', () => {
    setup({ webProvider: 'platform', webProviderIsDefault: true, connected: true })
    const { unmount } = render(<WebTab />)
    expect(screen.getByRole('radio', { name: /Gamut/i })).toBeChecked()
    expect(screen.getByText('(default)')).toBeInTheDocument()
    unmount()

    setup({ webProvider: 'exa', webProviderIsDefault: false, connected: true })
    render(<WebTab />)
    expect(screen.getByRole('radio', { name: /Exa/i })).toBeChecked()
    expect(screen.queryByText('(default)')).not.toBeInTheDocument()
  })

  it('disables the Gamut card when not signed into Gamut', () => {
    setup({ webProvider: 'native', webProviderIsDefault: true, connected: false })
    render(<WebTab />)

    expect(screen.getByRole('radio', { name: /Gamut/i })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('Requires Gamut account')).toBeInTheDocument()
  })

  it('pins the chosen vendor to the single webProvider field', async () => {
    setup({ webProvider: 'platform', webProviderIsDefault: true, connected: true })
    const user = userEvent.setup()
    render(<WebTab />)

    await user.click(screen.getByRole('radio', { name: /Native/i }))

    expect(mutateMock).toHaveBeenCalledWith({ webProvider: 'native' })
  })

  it('expands the Exa card config only when Exa is selected', () => {
    setup({ webProvider: 'native', webProviderIsDefault: true, connected: false })
    const { unmount } = render(<WebTab />)
    expect(screen.queryByTestId('api-key-input')).not.toBeInTheDocument()
    // The docs link lives in the card description, visible without selection
    expect(screen.getByRole('link', { name: /View Exa docs/i })).toBeInTheDocument()
    unmount()

    setup({ webProvider: 'exa', webProviderIsDefault: false, connected: false })
    render(<WebTab />)
    expect(screen.getByTestId('api-key-input')).toBeInTheDocument()
    expect(screen.getByTestId('api-key-input')).toHaveAttribute('data-layout', 'stacked')
  })
})
