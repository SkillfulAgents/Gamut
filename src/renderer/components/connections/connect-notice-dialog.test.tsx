// @vitest-environment jsdom
import { fakeLoginWindow } from '@renderer/test/fake-login-window'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useConnectAccount } from '@renderer/hooks/use-connect-account'
import { useMcpLoginWindow } from '@renderer/hooks/use-mcp-login-window'
import { useOAuthReconnect } from '@renderer/hooks/use-oauth-reconnect'
import { ConnectedAccountRequestItem } from '@shared/lib/tools/request-connected-account/request'
import { renderWithProviders } from '@renderer/test/test-utils'
import { SUPPORTED_PROVIDERS, type Provider } from '@shared/lib/account-providers/service-catalog'
import { AccountStatusBadge } from './account-status-badge'
import { LoginButton, RowReconnectButton, type LoginButtonProps } from './login-button'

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
    </QueryClientProvider>,
  )
}

const idle: LoginButtonProps = { pending: false, canCancel: false, onCancel: () => {}, cancelSide: 'none' }

// The screens' own shape: a hook owns the login window, and `LoginButton` starts it.
function Connect({ toolkit }: { toolkit: string }) {
  const { connect, connecting } = useConnectAccount({ location: 'test', onConnected: vi.fn() })
  return <LoginButton {...idle} toolkit={toolkit} label={connecting ? 'Connecting' : 'Connect'} onClick={() => void connect(toolkit)} />
}

function Reconnect({ toolkit }: { toolkit: string }) {
  const { reconnect, pendingAccountId } = useOAuthReconnect()
  const [result, setResult] = useState('none')
  return <>
    <LoginButton {...idle} toolkit={toolkit} label="Connect" onClick={() => void reconnect('acc-1', toolkit).then((r) => setResult(String(r)))} />
    <span data-testid="pending">{String(pendingAccountId)}</span>
    <span data-testid="result">{result}</span>
  </>
}

const request = vi.fn(async () => ({ redirectUrl: 'https://accounts.google.test', state: 's1' }))
// Remote MCP servers have no notice, Google's included: only connected accounts do.
function Mcp() {
  const { open } = useMcpLoginWindow(vi.fn())
  return <LoginButton {...idle} label="Connect" onClick={() => void open(request)} />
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

describe('the notice before a login', () => {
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

  // Word for word what the demo video sent for Google's review shows; the
  // per-service wording is pinned in connect-notice.test.ts.
  it.each([
    ['gmail', 'Connect GmailWhat Gamut can accessGamut will be able to read, send, change and delete your email, change Gmail settings such as filters and signatures, and see your contacts and Google profile details, so your agents can do things like summarize your inbox or draft a reply. Gamut also sees the email address of the Google account you choose.Who it’s shared withAny of this data an agent needs is shared with the AI model you use and the company that provides it.You’re in controlYou’ll sign in and confirm permissions on Google’s page.Privacy policyHow to disconnect and delete your dataCancelAgree and continue to GoogleClose'],
    ['youtube', 'Connect YouTubeWhat Gamut can accessGamut will be able to see and manage your YouTube channel, including uploading, changing and deleting videos, playlists, comments and captions, and seeing your channel analytics, so your agents can do things like upload a video or reply to a comment. Gamut also sees the email address of the Google account you choose.Who it’s shared withAny of this data an agent needs is shared with the AI model you use and the company that provides it.You’re in controlThis connection uses YouTube API Services. By continuing, you agree to the YouTube Terms of Service and Gamut’s privacy policy. The Google Privacy Policy also applies. You can remove Gamut’s access at any time, in Gamut or from Google’s security settings.You’ll sign in and confirm permissions on Google’s page.Privacy policyHow to disconnect and delete your dataCancelAgree and continue to GoogleClose'],
  ])('shows the %s notice word for word', async (toolkit, text) => {
    mount(<Connect toolkit={toolkit} />)
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect((await screen.findByTestId('connect-notice-dialog')).textContent).toBe(text)
  })

  // What makes the dialog generic: a provider other than Google gets a notice by
  // adding `connectNotice` to its catalog entry, with no change here.
  it('renders any catalog entry\'s notice, with nothing of Google\'s', async () => {
    const provider: Provider = {
      slug: 'notice_test_bank',
      displayName: 'Test Bank',
      icon: 'landmark',
      description: 'A provider that exists only in this test',
      category: 'Finance',
      connectNotice: {
        signInWith: 'Test Bank',
        access: 'Gamut will be able to see your balances.',
        sharing: 'Shared with the AI model you use.',
        terms: ['By continuing, you agree to the ', { text: 'Test Bank terms', href: 'https://bank.test/terms' }, '.'],
        links: [{ text: 'Help', href: 'https://bank.test/help' }],
      },
    }
    SUPPORTED_PROVIDERS.push(provider)
    try {
      mount(<Connect toolkit="notice_test_bank" />)
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
      const dialog = await screen.findByRole('dialog', { name: 'Connect Test Bank' })
      expect(dialog.textContent).toBe(
        'Connect Test BankWhat Gamut can accessGamut will be able to see your balances.Who it’s shared withShared with the AI model you use.'
        + 'You’re in controlBy continuing, you agree to the Test Bank terms.You’ll sign in and confirm permissions on Test Bank’s page.HelpCancelAgree and continue to Test BankClose',
      )
      expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]))
        .toEqual([['Test Bank terms', 'https://bank.test/terms'], ['Help', 'https://bank.test/help']])
      await userEvent.click(screen.getByRole('button', { name: 'Agree and continue to Test Bank' }))
      await waitFor(() => expect(initiates()).toHaveLength(1))
    } finally {
      SUPPORTED_PROVIDERS.splice(SUPPORTED_PROVIDERS.indexOf(provider), 1)
    }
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
      return <>{[first, second].map((name) => <LoginButton {...idle} key={name} toolkit={slug(name)} label={name} onClick={() => void connect(slug(name))} />)}</>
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
    renderWithProviders(ui)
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
    expect(screen.getByTestId('result')).toHaveTextContent('none')
    expect(screen.getByTestId('pending')).toHaveTextContent('null')
    expect(fakeLoginWindow.prepare).not.toHaveBeenCalled()
    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(button).toHaveFocus()

    await userEvent.click(button)
    expect(await screen.findByRole('dialog', { name: 'Connect Google Drive' })).toBeInTheDocument()
  })

  it('holds the sign-in an agent asked for, and counts nothing when it is cancelled', async () => {
    renderWithProviders(<ConnectedAccountRequestItem toolUseId="t" toolkit="gmail" sessionId="s" agentSlug="a" onComplete={vi.fn()} />)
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

  it.each([
    ['connect', <Connect key="c" toolkit="slack" />],
    ['reconnect', <Reconnect key="r" toolkit="slack" />],
    ['MCP sign-in', <Mcp key="m" />],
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
    const client = new QueryClient()
    const tree = (shown: boolean) => <QueryClientProvider client={client}>{shown && <Connect toolkit="gmail" />}</QueryClientProvider>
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
        <LoginButton {...idle} toolkit="slack" label="Slack" onClick={() => void reconnect('slack-1', 'slack')} />
        <LoginButton {...idle} toolkit="gmail" label="Gmail" onClick={() => void reconnect('gmail-1', 'gmail')} />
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

const WITH_NOTICE = SUPPORTED_PROVIDERS.filter((provider) => provider.connectNotice)

describe('the buttons that own the notice', () => {
  // connect-notice.test.ts keeps every Google service in this list.
  it.each(WITH_NOTICE.map(({ slug, displayName }) => [slug, displayName]))(
    'LoginButton starts a %s login only from Agree',
    async (slug, displayName) => {
      const start = vi.fn()
      render(<LoginButton {...idle} toolkit={slug} label="Connect" onClick={start} />)
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
      await screen.findByRole('dialog', { name: `Connect ${displayName}` })
      expect(start).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: AGREE }))
      expect(start).toHaveBeenCalledOnce()
    },
  )

  it('RowReconnectButton shows its row\'s notice, and no click in it reaches the row', async () => {
    const start = vi.fn()
    const selectRow = vi.fn()
    render(
      <div role="presentation" onClick={selectRow}>
        <RowReconnectButton reconnect={{ ...idle, toolkit: 'googlesheets', start }} />
      </div>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Connect Google Sheets' })).getByRole('button', { name: 'Cancel' }))
    expect(start).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await userEvent.click(await screen.findByRole('button', { name: AGREE }))
    expect(start).toHaveBeenCalledOnce()
    expect(selectRow).not.toHaveBeenCalled()
  })

  it.each([
    ['a click', () => userEvent.click(screen.getByRole('button', { name: /Expired/ }))],
    ['Enter', async () => { screen.getByRole('button', { name: /Expired/ }).focus(); await userEvent.keyboard('{Enter}') }],
  ])('the status badge reconnects a Google account only from Agree, after %s', async (_name, press) => {
    const reconnect = vi.fn()
    const openRow = vi.fn()
    render(
      <div role="presentation" onClick={openRow}>
        <AccountStatusBadge status="expired" toolkit="googledrive" onReconnect={reconnect} />
      </div>,
    )
    await press()
    await screen.findByRole('dialog', { name: 'Connect Google Drive' })
    expect(reconnect).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(reconnect).not.toHaveBeenCalled()

    await press()
    await userEvent.click(await screen.findByRole('button', { name: AGREE }))
    expect(reconnect).toHaveBeenCalledOnce()
    expect(openRow).not.toHaveBeenCalled()
  })

  it('the status badge reconnects any other account in the first click', async () => {
    const reconnect = vi.fn()
    render(<AccountStatusBadge status="expired" toolkit="slack" onReconnect={reconnect} />)
    await userEvent.click(screen.getByRole('button', { name: /Expired/ }))
    expect(reconnect).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

/**
 * No hook holds a login back any more: the button does. So a screen that starts
 * a connected-account login must hand its button the service. Each file that can
 * start one is listed with the line that does so; a new one fails here until it
 * is added with its own.
 */
describe('every screen that starts a connected-account login', () => {
  const STARTS_A_LOGIN = /\b(useOAuthReconnect|useConnectAccount|useConnectionArrival)\(|connected-accounts\/initiate/
  const HANDS_OVER_THE_SERVICE: Record<string, string[]> = {
    // LoginButton
    'renderer/components/connections/integration-directory-dialog.tsx': ['toolkit={provider.slug}'],
    'renderer/components/connections/integration-row-actions.tsx': ['toolkit={toolkit}'],
    'renderer/components/volumes/volume-account-step.tsx': ['toolkit={toolkit}'],
    'shared/lib/tools/account-reauth/request.tsx': ['toolkit={toolkit}'],
    // LoginButton twice, and RowReconnectButton
    'shared/lib/tools/request-connected-account/request.tsx': ['toolkit={toolkit}', 'toolkit: account.toolkitSlug,'],
    // AccountStatusBadge, whose props require the service beside `onReconnect`
    'renderer/components/agents/agent-home/home-connections.tsx': ['toolkit={conn.toolkit}'],
    'renderer/components/team-brain/team-brain-overview.tsx': ['toolkit={account.toolkitSlug}'],
    // ConnectionRow, which hands `row.toolkit` to AccountStatusBadge
    'renderer/components/connections/connections-list.tsx': ['<ConnectionRow'],
    // ConnectionRow, and the arrival, which has no button: the tab renders the notice
    'renderer/components/settings/connections-tab.tsx': ['<ConnectionRow', '{arrivalConnectNotice}'],
  }
  // What those screens call. None of these decides whether a login may start.
  const PLUMBING = [
    'renderer/hooks/use-connect-account.ts',
    'renderer/hooks/use-connected-accounts.ts',
    'renderer/hooks/use-connection-arrival.ts',
    'renderer/hooks/use-oauth-reconnect.ts',
  ]

  const src = join(process.cwd(), 'src')
  const starters = (['renderer', 'shared/lib/tools'] as const)
    .flatMap((root) => readdirSync(join(src, root), { recursive: true, encoding: 'utf8' }).map((file) => `${root}/${file}`))
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !PLUMBING.includes(file))
    .filter((file) => STARTS_A_LOGIN.test(readFileSync(join(src, file), 'utf8')))

  it('is listed here', () => {
    expect(starters.sort()).toEqual(Object.keys(HANDS_OVER_THE_SERVICE).sort())
  })

  it.each(Object.entries(HANDS_OVER_THE_SERVICE))('%s hands its button the service', (file, lines) => {
    const source = readFileSync(join(src, file), 'utf8')
    for (const line of lines) expect(source).toContain(line)
  })

  it('ConnectionRow hands its badge the row\'s service', () => {
    expect(readFileSync(join(src, 'renderer/components/connections/connection-row.tsx'), 'utf8')).toContain('toolkit={row.toolkit}')
  })
})
