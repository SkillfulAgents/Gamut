// @vitest-environment jsdom
import { fakeLoginWindow } from '@renderer/test/fake-login-window'
import { useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useConnectAccount } from '@renderer/hooks/use-connect-account'
import { useLoginWindow } from '@renderer/hooks/use-login-window'
import { useMcpLoginWindow } from '@renderer/hooks/use-mcp-login-window'
import { useOAuthReconnect } from '@renderer/hooks/use-oauth-reconnect'
import { ConnectedAccountRequestItem } from '@shared/lib/tools/request-connected-account/request'
import { renderWithProviders } from '@renderer/test/test-utils'
import { GoogleAccessDialog } from './google-access-dialog'

vi.mock('@renderer/lib/oauth-popup', () => import('@renderer/test/fake-login-window'))

const mockApiFetch = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/api', () => ({ apiFetch: (...args: unknown[]) => mockApiFetch(...args) }))

const track = vi.hoisted(() => vi.fn())
vi.mock('@renderer/context/analytics-context', async (original) => ({
  ...await original<typeof import('@renderer/context/analytics-context')>(),
  useAnalyticsTracking: () => ({ track }),
}))

const AGREE = 'Agree and continue to Google'
const initiates = () => mockApiFetch.mock.calls.filter(([url]) => url === '/api/connected-accounts/initiate')

function mount(children: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
      <GoogleAccessDialog />
    </QueryClientProvider>,
  )
}

function Connect({ toolkit }: { toolkit: string }) {
  const { connect, connecting } = useConnectAccount({ location: 'test', onConnected: vi.fn() })
  return <button onClick={() => void connect(toolkit)}>{connecting ? 'Connecting' : 'Connect'}</button>
}

function Reconnect({ toolkit }: { toolkit: string }) {
  const { reconnect, pendingAccountId } = useOAuthReconnect()
  const [result, setResult] = useState('none')
  return <>
    <button onClick={() => void reconnect('acc-1', toolkit).then((r) => setResult(String(r)))}>Connect</button>
    <span data-testid="pending">{String(pendingAccountId)}</span>
    <span data-testid="result">{result}</span>
  </>
}

const request = vi.fn(async () => ({ redirectUrl: 'https://accounts.google.test', state: 's1' }))
function Mcp({ url }: { url: string }) {
  const { open } = useMcpLoginWindow(vi.fn())
  return <button onClick={() => void open(request, { mcpUrl: url, name: 'BigQuery' })}>Connect</button>
}

beforeEach(() => {
  fakeLoginWindow.prepare.mockClear()
  fakeLoginWindow.navigate.mockClear()
  track.mockClear()
  request.mockClear()
  delete (window as { electronAPI?: unknown }).electronAPI
  mockApiFetch.mockReset().mockImplementation(async (url: string) => Response.json(
    url === '/api/connected-accounts' ? { accounts: [] } : { connectionId: 'c1', redirectUrl: 'https://login.test', providerSlug: 'x' },
  ))
})

describe('the notice before a Google login', () => {
  it('says what is accessed and shared, and links the policy and the help page', async () => {
    mount(<Connect toolkit="googlecalendar" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    const dialog = await screen.findByRole('dialog', { name: 'Connect Google Calendar' })
    expect(dialog).toHaveTextContent('see, change, share and delete your calendars and events')
    expect(dialog).toHaveTextContent('shared with the AI model you use')
    expect(dialog).toHaveTextContent('You’ll sign in and confirm permissions on Google’s page.')
    for (const [name, href] of [
      ['Privacy policy', 'https://www.gamut.so/pages/privacy-policy'],
      ['How to disconnect and delete your data', 'https://www.gamut.so/docs/connections/google-data'],
    ]) {
      const link = screen.getByRole('link', { name })
      expect(link).toHaveAttribute('href', href)
      expect(link).toHaveAttribute('target', '_blank')
    }
    // A stray Enter must not agree.
    expect(screen.getByRole('button', { name: AGREE })).not.toHaveFocus()
  })

  // YouTube API Services Developer Policies III.A.1, III.A.2 and III.D.2 (SUP-1916).
  it('shows YouTube its own notice: YouTube API Services, the terms agreed to, and where to remove access', async () => {
    mount(<Connect toolkit="youtube" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    const dialog = await screen.findByRole('dialog', { name: 'Connect YouTube' })
    expect(dialog).toHaveTextContent('Gamut will be able to see and manage your YouTube channel, including uploading')
    expect(dialog).toHaveTextContent('shared with the AI model you use')
    expect(dialog).toHaveTextContent(
      'This connection uses YouTube API Services. By continuing, you agree to the YouTube Terms of Service and Gamut’s privacy policy. '
      + 'The Google Privacy Policy also applies. You can remove Gamut’s access at any time, in Gamut or from Google’s security settings.',
    )
    expect(dialog).toHaveTextContent('You’ll sign in and confirm permissions on Google’s page.')
    for (const [name, href] of [
      ['YouTube Terms of Service', 'https://www.youtube.com/t/terms'],
      ['Gamut’s privacy policy', 'https://www.gamut.so/pages/privacy-policy'],
      ['Google Privacy Policy', 'https://www.google.com/policies/privacy'],
      ['Google’s security settings', 'https://security.google.com/settings/security/permissions'],
      ['Privacy policy', 'https://www.gamut.so/pages/privacy-policy'],
      ['How to disconnect and delete your data', 'https://www.gamut.so/docs/connections/google-data'],
    ]) {
      const link = screen.getByRole('link', { name })
      expect(link).toHaveAttribute('href', href)
      // The same way out as the notice's other links: a tab on the web, the person's browser on the desktop.
      expect(link).toHaveAttribute('target', '_blank')
    }
  })

  it('keeps the YouTube terms out of every other Google notice', async () => {
    mount(<Connect toolkit="gmail" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))

    const dialog = await screen.findByRole('dialog', { name: 'Connect Gmail' })
    expect(dialog).not.toHaveTextContent('YouTube')
    expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(['Privacy policy', 'How to disconnect and delete your data'])
    expect(screen.getByRole('heading', { name: 'You’re in control' }).nextElementSibling).toHaveTextContent(
      /^You’ll sign in and confirm permissions on Google’s page\.Privacy policyHow to disconnect and delete your data$/,
    )
  })

  // Agreement is never remembered, so agreeing to one notice cannot stand in for the other.
  it.each([
    ['Gmail', 'YouTube'],
    ['YouTube', 'Gmail'],
  ])('agreeing to the %s notice does not agree to the %s one', async (first, second) => {
    const slug = (name: string) => name.toLowerCase()
    function Both() {
      const { connect } = useConnectAccount({ location: 'test', onConnected: vi.fn() })
      return <>{[first, second].map((name) => <button key={name} onClick={() => void connect(slug(name))}>{name}</button>)}</>
    }
    mount(<Both />)
    await userEvent.click(screen.getByRole('button', { name: first }))
    await screen.findByRole('dialog', { name: `Connect ${first}` })
    await userEvent.click(screen.getByRole('button', { name: AGREE }))
    await waitFor(() => expect(initiates()).toHaveLength(1))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: second }))
    const dialog = await screen.findByRole('dialog', { name: `Connect ${second}` })
    expect(initiates()).toHaveLength(1)
    if (second === 'YouTube') expect(dialog).toHaveTextContent('This connection uses YouTube API Services.')
    else expect(dialog).not.toHaveTextContent('YouTube')
    await userEvent.click(screen.getByRole('button', { name: AGREE }))
    await waitFor(() => expect(initiates()).toHaveLength(2))
  })

  it.each([
    ['a reconnect', <Reconnect key="r" toolkit="youtube" />],
    ['an agent\'s request', <ConnectedAccountRequestItem key="a" toolUseId="t" toolkit="youtube" sessionId="s" agentSlug="a" onComplete={vi.fn()} />],
  ])('shows the YouTube notice before %s too', async (_name, ui) => {
    renderWithProviders(<>{ui}<GoogleAccessDialog /></>)
    await userEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    const dialog = await screen.findByRole('dialog', { name: 'Connect YouTube' })
    expect(dialog).toHaveTextContent('This connection uses YouTube API Services.')
    expect(initiates()).toHaveLength(0)
  })

  it.each([
    ['a connect', <Connect key="c" toolkit="gmail" />],
    ['a reconnect', <Reconnect key="r" toolkit="gmail" />],
  ])('holds %s until Agree, and opens the window inside that click', async (_name, ui) => {
    mount(ui)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    const agree = await screen.findByRole('button', { name: AGREE })
    expect(fakeLoginWindow.prepare).not.toHaveBeenCalled()
    expect(initiates()).toHaveLength(0)

    let openedInsideClick = false
    act(() => {
      agree.click()
      // Still in the click's own call stack: nothing was awaited, so no popup blocker steps in.
      openedInsideClick = fakeLoginWindow.prepare.mock.calls.length === 1
    })
    expect(openedInsideClick).toBe(true)
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalledWith('https://login.test'))
    expect(initiates()).toHaveLength(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  const dismissals: [string, () => Promise<unknown>][] = [
    ['Cancel', () => userEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['the X', () => userEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['a click outside', async () => {
      // Radix listens for outside presses from the tick after it opens.
      await act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0) }))
      const overlay = document.querySelector('.fixed.inset-0')!
      fireEvent.pointerDown(overlay, { button: 0, pointerType: 'mouse' })
      fireEvent.click(overlay)
    }],
  ]
  it.each(dismissals)('starts nothing after %s, and asks again the next time', async (_name, dismiss) => {
    mount(<Reconnect toolkit="googledrive" />)
    const button = screen.getByRole('button', { name: 'Connect' })
    await userEvent.click(button)
    await screen.findByRole('dialog')
    await dismiss()

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('result')).toHaveTextContent('undefined')
    expect(screen.getByTestId('pending')).toHaveTextContent('null')
    expect(fakeLoginWindow.prepare).not.toHaveBeenCalled()
    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(button).toHaveFocus()

    await userEvent.click(button)
    expect(await screen.findByRole('dialog', { name: 'Connect Google Drive' })).toBeInTheDocument()
  })

  it('holds the sign-in an agent asked for, and counts nothing when it is cancelled', async () => {
    const card = (toolkit: string) => <>
      <ConnectedAccountRequestItem toolUseId="t" toolkit={toolkit} sessionId="s" agentSlug="a" onComplete={vi.fn()} />
      <GoogleAccessDialog />
    </>
    renderWithProviders(card('gmail'))
    await userEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    await screen.findByRole('dialog', { name: 'Connect Gmail' })
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(initiates()).toHaveLength(0)
    expect(track).not.toHaveBeenCalled()

    await userEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    await userEvent.click(await screen.findByRole('button', { name: AGREE }))
    await waitFor(() => expect(initiates()).toHaveLength(1))
    expect(track).toHaveBeenCalledExactlyOnceWith('account_added', { slug: 'gmail', location: 'session' })
  })

  it('holds a Google MCP server\'s sign-in', async () => {
    mount(<Mcp url="https://bigquery.googleapis.com/mcp" />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByRole('dialog', { name: 'Connect BigQuery' })
    expect(request).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: AGREE }))
    expect(request).toHaveBeenCalledOnce()
  })

  it.each([
    ['connect', <Connect key="c" toolkit="slack" />],
    ['reconnect', <Reconnect key="r" toolkit="slack" />],
    ['MCP sign-in', <Mcp key="m" url="https://mcp.linear.app/mcp" />],
  ])('leaves a non-Google %s as it was: the window opens in the first click', async (_name, ui) => {
    mount(ui)
    act(() => {
      screen.getByRole('button', { name: 'Connect' }).click()
      expect(fakeLoginWindow.prepare).toHaveBeenCalledOnce()
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(fakeLoginWindow.navigate).toHaveBeenCalled())
  })

  it('goes away with the screen that asked, so Agree cannot open a window nobody is waiting on', async () => {
    function Screen() {
      const { open } = useLoginWindow()
      return <button onClick={() => void open(async () => 'https://login.test', { service: { toolkit: 'gmail' } })}>Connect</button>
    }
    const client = new QueryClient()
    const tree = (shown: boolean) => <QueryClientProvider client={client}>{shown && <Screen />}<GoogleAccessDialog /></QueryClientProvider>
    const { rerender } = render(tree(true))
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await screen.findByRole('dialog')
    rerender(tree(false))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(fakeLoginWindow.prepare).not.toHaveBeenCalled()
  })

  it('keeps a sign-in that is already open when a second one is cancelled at the notice', async () => {
    function Rows() {
      const { reconnect, pendingAccountId } = useOAuthReconnect()
      return <>
        <button onClick={() => void reconnect('slack-1', 'slack')}>Slack</button>
        <button onClick={() => void reconnect('gmail-1', 'gmail')}>Gmail</button>
        <span data-testid="pending">{String(pendingAccountId)}</span>
      </>
    }
    mount(<Rows />)
    await userEvent.click(screen.getByRole('button', { name: 'Slack' }))
    await userEvent.click(screen.getByRole('button', { name: 'Gmail' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.getByTestId('pending')).toHaveTextContent('slack-1')
  })
})
