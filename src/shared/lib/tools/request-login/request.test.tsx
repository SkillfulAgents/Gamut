// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders as render } from '@renderer/test/test-utils'
import { registerVoiceModeExit } from '@renderer/lib/voice-mode-handoff'
import { LoginRequestItem } from './request'
import { resetLoginRequestStore } from './login-request-store'
import type { LoginContext } from './login-request'

const mockApiFetch = vi.fn()
vi.mock('@renderer/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}))

const mockToast = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: mockToast }))

const electron = vi.hoisted(() => ({ value: false }))
vi.mock('@renderer/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/lib/env')>()),
  isElectron: () => electron.value,
}))

const BASE = '/api/agents/my-agent/sessions/s-1'
const EMPTY_VAULT = { site: 'github.com', otherMembers: 0, identity: null, accounts: [], providerAccounts: [], providers: [] }
const CONTEXT: LoginContext = {
  origin: 'https://github.com',
  url: 'https://github.com/login',
  topOrigin: 'https://github.com',
  submit: true,
  fields: [
    { kind: 'username', label: 'Username or email address', inputType: 'email', inputMode: '', autocomplete: 'username', maxLength: -1 },
    { kind: 'password', label: 'Password', inputType: 'password', inputMode: '', autocomplete: 'current-password', maxLength: -1 },
    { kind: 'otp', label: 'Authentication code', inputType: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 1 },
  ],
  held: [],
  providers: [],
  ways: [],
}

const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: () => Promise.resolve(body) })

type Route = (init?: RequestInit) => ReturnType<typeof json> | Promise<ReturnType<typeof json>>
let routes: Record<string, Route>

function props(extra: Partial<Parameters<typeof LoginRequestItem>[0]> = {}) {
  return {
    toolUseId: 'tu-1',
    // The agent's words: never the title, and never trusted for the site.
    message: 'Sign in to totally-not-github.example so the agent can read settings.',
    fields: [
      { kind: 'username' as const, label: 'Username or email address' },
      { kind: 'password' as const, label: 'Password' },
      { kind: 'otp' as const, label: 'Authentication code' },
    ],
    sessionId: 's-1',
    agentSlug: 'my-agent',
    onComplete: vi.fn(),
    ...extra,
  }
}

function posted(path: string): Record<string, unknown>[] {
  return mockApiFetch.mock.calls
    .filter(([url, init]) => url === `${BASE}${path}` && (init as RequestInit | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
}

function contextIs(context: Partial<LoginContext> | Route) {
  routes[`${BASE}/login-request?toolUseId=tu-1`] = typeof context === 'function' ? context : () => json(200, { ...CONTEXT, ...context })
}

async function ready() {
  const first = await screen.findByTestId('login-field-0')
  await waitFor(() => expect(first).not.toBeDisabled())
  return first
}

describe('LoginRequestItem', () => {
  beforeEach(() => {
    resetLoginRequestStore()
    mockApiFetch.mockReset()
    mockToast.warning.mockReset()
    mockToast.success.mockReset()
    electron.value = false
    routes = {
      [`${BASE}/login-request?toolUseId=tu-1`]: () => json(200, CONTEXT),
      // No saved accounts: the form opens on the fields.
      [`${BASE}/login-request/vault?toolUseId=tu-1`]: () => json(200, EMPTY_VAULT),
      [`${BASE}/browser-credentials?toolUseId=tu-1`]: () => json(200, {
        provider: 'apple-passwords', providerLabel: 'Apple Passwords', status: 'ready', installable: true,
        origin: CONTEXT.origin, suggestions: [{ id: 'opaque-1', username: 'octocat', domain: 'github.com' }],
      }),
      [`${BASE}/fill-login-credential`]: () => json(200, { success: true, filled: 2, failed: 0, submitted: true, problems: [] }),
      [`${BASE}/fill-login`]: () => json(200, { success: true, filled: 3, failed: 0, submitted: true, problems: [] }),
      [`${BASE}/complete-login`]: () => json(200, { success: true }),
      [`${BASE}/messages`]: () => json(200, {}),
    }
    mockApiFetch.mockImplementation((url: string, init?: RequestInit) => {
      const route = routes[url]
      return Promise.resolve(route ? route(init) : json(404, { error: `unrouted ${url}` }))
    })
  })

  it('titles the card with the site the browser reported, not the agent\'s words', async () => {
    render(<LoginRequestItem {...props()} />)
    expect(await screen.findByText('Sign in to github.com')).toBeInTheDocument()
    // The address the values go to is the subtitle; the agent's words are not on the card.
    expect(screen.getByTestId('login-origin')).toHaveTextContent('https://github.com')
    expect(screen.queryByText(/totally-not-github\.example/)).toBeNull()
  })

  it('says exactly what the agent can see: the username, never the password or code', async () => {
    render(<LoginRequestItem {...props()} />)
    await ready()
    expect(screen.getByTestId('login-privacy')).toHaveTextContent(
      'The agent can see your username. The agent never sees the password or code. Only filled on github.com.',
    )
  })

  it('labels fields in the app\'s words, and says the kind beside a label the agent chose', async () => {
    contextIs({ fields: [...CONTEXT.fields, { kind: 'text', label: 'Password', inputType: 'text', inputMode: '', autocomplete: '', maxLength: -1 }] })
    render(<LoginRequestItem {...props({ fields: [...props().fields, { kind: 'text', label: 'Password' }] })} />)
    await ready()
    expect(screen.getByTestId('login-field-0')).toHaveAccessibleName('Email or username')
    expect(screen.getByTestId('login-field-1')).toHaveAccessibleName('Password')
    expect(screen.queryByTestId('login-field-kind-0')).toBeNull()
    expect(screen.queryByTestId('login-field-kind-1')).toBeNull()
    expect(screen.getByTestId('login-field-kind-2')).toHaveTextContent('code')
    // A label the agent chose cannot pass for another kind.
    expect(screen.getByTestId('login-field-kind-3')).toHaveTextContent('other')
  })

  it('notes a form in a frame of another site, and plain-HTTP sites', async () => {
    contextIs({ origin: 'http://login.example.net', topOrigin: 'https://shop.example.com' })
    render(<LoginRequestItem {...props()} />)
    expect(await screen.findByTestId('login-framed')).toHaveTextContent('In a frame on shop.example.com')
    expect(screen.getByTestId('login-insecure')).toHaveTextContent('Not encrypted (http)')
  })

  it('shows no fields until the browser has located them and the saved accounts are known', async () => {
    let release!: () => void
    contextIs(() => new Promise((resolve) => { release = () => resolve(json(200, CONTEXT)) }))
    render(<LoginRequestItem {...props()} />)
    expect(await screen.findByText('Locating the sign-in form on the page…')).toBeInTheDocument()
    expect(screen.getByTestId('login-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('login-form')).toBeNull()
    expect(screen.queryByTestId('login-submit')).toBeNull()
    expect(screen.getByTestId('login-decline')).not.toBeDisabled()
    release()
    await waitFor(() => expect(screen.getByLabelText('Password')).not.toBeDisabled())
    expect(screen.queryByTestId('login-loading')).toBeNull()
    // Focused once usable.
    expect(screen.getByTestId('login-field-0')).toHaveFocus()
  })

  it('opens on the fields when the saved accounts cannot be loaded', async () => {
    routes[`${BASE}/login-request/vault?toolUseId=tu-1`] = () => json(500, { error: 'Saved accounts could not be loaded' })
    render(<LoginRequestItem {...props()} />)
    await waitFor(() => expect(screen.getByTestId('login-field-0')).not.toBeDisabled(), { timeout: 4000 })
    expect(screen.queryByTestId('login-vault-accounts')).toBeNull()
  })

  it('tries again while the browser is still locating the fields', async () => {
    let calls = 0
    contextIs(() => (++calls === 1 ? json(404, { error: 'The sign-in form is still being located' }) : json(200, CONTEXT)))
    render(<LoginRequestItem {...props()} />)
    await waitFor(() => expect(screen.getByTestId('login-field-0')).not.toBeDisabled(), { timeout: 3000 })
    expect(calls).toBe(2)
    expect(screen.queryByTestId('login-unavailable')).not.toBeInTheDocument()
  })

  it('keeps every value out of password managers, with masked text instead of password inputs', async () => {
    render(<LoginRequestItem {...props()} />)
    const username = await ready()
    expect(username).toHaveAttribute('type', 'text')
    expect(username).toHaveAttribute('inputmode', 'email')
    expect(username).toHaveAttribute('autocomplete', 'off')
    expect(username).toHaveAttribute('data-1p-ignore', 'true')
    const password = screen.getByLabelText('Password')
    expect(password).toHaveAttribute('type', 'text')
    expect(password.className).toContain('[-webkit-text-security:disc]')
    expect(password).toHaveAttribute('autocomplete', 'off')
    expect(password).toHaveAttribute('data-lpignore', 'true')
    // The one hint kept: the OS offers a code from an SMS.
    const code = screen.getByLabelText('Authentication code')
    expect(code).toHaveAttribute('autocomplete', 'one-time-code')
    expect(code).toHaveAttribute('inputmode', 'numeric')
    // A code split across one-character boxes on the page is typed whole here.
    expect(code).not.toHaveAttribute('maxlength')
    // No native validation: an "email or phone" field takes a phone number.
    expect(screen.getByTestId('login-form')).toHaveAttribute('novalidate')
  })

  it('uses real password inputs in the desktop app, which has no password manager, with a labelled toggle', async () => {
    electron.value = true
    const user = userEvent.setup()
    render(<LoginRequestItem {...props()} />)
    await ready()
    const password = screen.getByLabelText('Password')
    expect(password).toHaveAttribute('type', 'password')
    expect(password.className).not.toContain('[-webkit-text-security:disc]')
    const toggle = screen.getByRole('button', { name: 'Show Password' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await user.click(toggle)
    expect(password).toHaveAttribute('type', 'text')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
  })

  it('takes focus once the fields are ready — unless the user is typing somewhere else', async () => {
    const user = userEvent.setup()
    let release!: () => void
    contextIs(() => new Promise((resolve) => { release = () => resolve(json(200, CONTEXT)) }))
    render(<><input aria-label="Composer" /><LoginRequestItem {...props()} /></>)
    await user.click(screen.getByLabelText('Composer'))
    await user.keyboard('half a sente')
    release()
    await ready()
    expect(screen.getByLabelText('Composer')).toHaveFocus()
  })

  it('moves focus to the first field when nothing else has it', async () => {
    render(<LoginRequestItem {...props()} />)
    const first = await ready()
    await waitFor(() => expect(first).toHaveFocus())
  })

  it('ties an error to the fields it is about', async () => {
    const user = userEvent.setup()
    routes[`${BASE}/fill-login`] = () => json(502, { error: 'The browser is unavailable' })
    render(<LoginRequestItem {...props()} />)
    await ready()
    await user.type(screen.getByLabelText('Email or username'), 'octocat')
    await user.type(screen.getByLabelText('Password'), 'pw-1')
    await user.type(screen.getByLabelText('Authentication code'), '123456')
    await user.click(screen.getByTestId('login-submit'))
    const error = await screen.findByTestId('login-error')
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-describedby', error.id)
  })

  it('sends one value per field to the site the form showed, then resolves', async () => {
    const user = userEvent.setup()
    const onComplete = vi.fn()
    render(<LoginRequestItem {...props({ onComplete })} />)
    const username = await ready()
    // Never greyed out: clicked with nothing entered, each empty field says what it needs and the first takes focus.
    await user.click(screen.getByTestId('login-submit'))
    expect(posted('/fill-login')).toEqual([])
    expect(screen.getByTestId('login-field-missing-0')).toHaveTextContent('Enter your email or username')
    expect(screen.getByTestId('login-field-missing-1')).toHaveTextContent('Enter your password')
    expect(username).toHaveFocus()

    await user.type(username, '+1 555 0100')
    expect(screen.queryByTestId('login-field-missing-0')).toBeNull()
    await user.type(screen.getByLabelText('Password'), 'hunter2-hunter2')
    await user.type(screen.getByLabelText('Authentication code'), '482913')
    await user.click(screen.getByTestId('login-submit'))

    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(posted('/fill-login')).toEqual([{
      toolUseId: 'tu-1',
      origin: 'https://github.com',
      values: ['+1 555 0100', 'hunter2-hunter2', '482913'],
      // "Save for later" is on by default.
      save: true,
    }])
    expect(screen.getByTestId('login-request-completed')).toHaveAttribute('data-status', 'filled')
    expect(mockToast.warning).not.toHaveBeenCalled()
  })

  it('offers no authenticator app on the first step, only "Save for later"', async () => {
    render(<LoginRequestItem {...props()} />)
    await ready()
    expect(screen.getByTestId('login-save-section')).toBeInTheDocument()
    expect(screen.queryByTestId('login-add-method')).toBeNull()
  })

  it('asks the agent for an authenticator app at once when the user ticks the box on a code step', async () => {
    const user = userEvent.setup()
    contextIs({ fields: [{ kind: 'otp', label: 'Authentication code', inputType: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6, from: 'text_message' }] })
    routes[`${BASE}/login-request/vault?toolUseId=tu-1`] = () => json(200, {
      site: 'github.com', otherMembers: 0, identity: 'octocat', accounts: [], providerAccounts: [], providers: [],
      addMethod: { accountId: 'acc-1', username: 'octocat', requested: false },
    })
    routes[`${BASE}/login-request/method`] = () => json(200, { requested: true })
    render(<LoginRequestItem {...props({ fields: [{ kind: 'otp', label: 'Authentication code' }] })} />)
    await ready()

    await user.click(await screen.findByTestId('login-add-method'))
    await waitFor(() => expect(posted('/login-request/method')).toEqual([{ toolUseId: 'tu-1' }]))
    // Asked: it stays ticked, and is not taken back from here.
    await waitFor(() => expect(screen.getByTestId('login-add-method')).toBeDisabled())
    expect(screen.getByTestId('login-add-method')).toBeChecked()
    expect(screen.getByTestId('login-add-method-section')).toHaveTextContent('Asked')
    expect(posted('/fill-login')).toEqual([])
  })

  it('lets the user pick a way on a page that asks how to verify it\'s you, with the box beside', async () => {
    const user = userEvent.setup()
    const ways = [
      { label: 'Get a code at •••12', method: 'text_message', clickable: true },
      { label: 'Tap Yes on your phone', method: 'phone_prompt', clickable: true },
    ] as const
    contextIs({ fields: [], ways: [...ways] })
    routes[`${BASE}/login-request/vault?toolUseId=tu-1`] = () => json(200, {
      site: 'github.com', otherMembers: 0, identity: 'octocat', accounts: [], providerAccounts: [], providers: [],
      addMethod: { accountId: 'acc-1', username: 'octocat', requested: false },
    })
    routes[`${BASE}/login-way`] = () => json(200, { success: true, clicked: true, problems: [] })
    const onComplete = vi.fn()
    render(<LoginRequestItem {...props({ fields: [], ways: [...ways], onComplete })} />)

    expect(await screen.findByTestId('login-way-0')).toHaveTextContent('Get a code at •••12')
    expect(await screen.findByTestId('login-add-method')).not.toBeChecked()
    expect(screen.queryByTestId('login-form')).toBeNull()
    await user.click(screen.getByTestId('login-way-1'))

    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(posted('/login-way')).toEqual([{ toolUseId: 'tu-1', origin: 'https://github.com', index: 1 }])
    expect(screen.getByTestId('login-request-completed')).toHaveAttribute('data-status', 'way')
  })

  it('shows the page\'s only prompt, done by the user on their device', async () => {
    const user = userEvent.setup()
    const ways = [{ label: 'Check your phone: tap Yes', method: 'phone_prompt', clickable: false }] as const
    contextIs({ fields: [], ways: [...ways] })
    routes[`${BASE}/login-way`] = () => json(200, { success: true, clicked: false, problems: [] })
    render(<LoginRequestItem {...props({ fields: [], ways: [...ways] })} />)

    expect(await screen.findByTestId('login-way-prompt')).toHaveTextContent('Check your phone: tap Yes')
    expect(screen.queryByTestId('login-ways')).toBeNull()
    // No account of the user's here: nothing to add an app to.
    expect(screen.queryByTestId('login-add-method')).toBeNull()
    await user.click(screen.getByTestId('login-way-done'))
    await waitFor(() => expect(posted('/login-way')).toEqual([{ toolUseId: 'tu-1', origin: 'https://github.com', index: 0 }]))
  })

  it('says what was kept when the browser had closed before the user answered', async () => {
    const user = userEvent.setup()
    const onComplete = vi.fn()
    routes[`${BASE}/fill-login`] = () => json(200, { success: true, browserClosed: true, kept: { how: 'saved', username: '+1 555 0100' } })
    render(<LoginRequestItem {...props({ onComplete })} />)
    const username = await ready()
    await user.type(username, '+1 555 0100')
    await user.type(screen.getByLabelText('Password'), 'hunter2-hunter2')
    await user.type(screen.getByLabelText('Authentication code'), '482913')
    await user.click(screen.getByTestId('login-submit'))

    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(screen.getByTestId('login-request-completed')).toHaveAttribute('data-status', 'browser_closed')
    expect(screen.getByTestId('login-request-completed')).toHaveTextContent('Saved for the agent')
    expect(mockToast.success).toHaveBeenCalledWith('+1 555 0100 is saved', expect.objectContaining({ description: expect.stringContaining('signs in with this') }))
  })

  it('says what is kept for the agent when the user did not save it, and when nothing could be', async () => {
    const user = userEvent.setup()
    routes[`${BASE}/fill-login`] = () => json(200, { success: true, browserClosed: true, kept: { how: 'held', username: 'octocat' } })
    const first = render(<LoginRequestItem {...props()} />)
    const username = await ready()
    await user.type(username, 'octocat')
    await user.type(screen.getByLabelText('Password'), 'hunter2-hunter2')
    await user.type(screen.getByLabelText('Authentication code'), '482913')
    await user.click(screen.getByTestId('login-submit'))
    await waitFor(() => expect(screen.getByTestId('login-request-completed')).toHaveTextContent('Kept for the agent'))
    expect(mockToast.success).toHaveBeenCalledWith('octocat is kept for the agent', expect.objectContaining({ description: expect.stringContaining('within 30 minutes') }))
    first.unmount()

    resetLoginRequestStore()
    routes[`${BASE}/fill-login`] = () => json(200, { success: true, browserClosed: true })
    render(<LoginRequestItem {...props()} />)
    await user.type(await ready(), 'octocat')
    await user.type(screen.getByLabelText('Password'), 'hunter2-hunter2')
    await user.type(screen.getByLabelText('Authentication code'), '482913')
    await user.click(screen.getByTestId('login-submit'))
    await waitFor(() => expect(screen.getByTestId('login-request-completed')).toHaveTextContent('The browser had closed'))
    expect(mockToast.warning).toHaveBeenCalledWith('The browser had closed', expect.objectContaining({ description: expect.stringContaining('asks you') }))
  })

  it('confirms the save and dismisses the password form when the browser never confirmed the fill', async () => {
    const user = userEvent.setup()
    const onComplete = vi.fn()
    routes[`${BASE}/fill-login`] = () => json(200, { success: true, fillUnconfirmed: true, saved: { site: 'github.com', username: 'octocat' } })
    render(<LoginRequestItem {...props({ onComplete })} />)
    await user.type(await ready(), 'octocat')
    await user.type(screen.getByLabelText('Password'), 'synthetic-password')
    await user.type(screen.getByLabelText('Authentication code'), '482913')
    await user.click(screen.getByTestId('login-submit'))
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(screen.getByTestId('login-request-completed')).toHaveTextContent('Saved for the agent')
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(mockToast.success).toHaveBeenCalledWith('octocat is saved', expect.objectContaining({ description: expect.stringContaining('reopen it if needed') }))
  })

  it('keeps every digit of a code pasted with separators, applying the page\'s limit to the code', async () => {
    const user = userEvent.setup()
    contextIs({ fields: [{ kind: 'otp', label: 'Verification code', inputType: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6 }] })
    render(<LoginRequestItem {...props({ fields: [{ kind: 'otp', label: 'Verification code' }] })} />)
    const code = await ready()
    expect(code).not.toHaveAttribute('maxlength')

    await user.click(code)
    await user.paste('123 456')
    expect(code).toHaveValue('123456')
    await user.clear(code)
    await user.paste('123-4567')
    expect(code).toHaveValue('123456')

    await user.click(screen.getByTestId('login-submit'))
    await waitFor(() => expect(posted('/fill-login')).toHaveLength(1))
    expect(posted('/fill-login')[0].values).toEqual(['123456'])
  })

  it('says so where it outlives the card when nothing went into the page', async () => {
    const user = userEvent.setup()
    routes[`${BASE}/fill-login`] = () => json(200, { success: true, filled: 0, failed: 2, submitted: false, problems: ['Password: @e6 is not visible'] })
    contextIs({ fields: CONTEXT.fields.slice(0, 2) })
    render(<LoginRequestItem {...props({ fields: props().fields.slice(0, 2) })} />)
    const username = await ready()
    await user.type(username, 'octocat')
    await user.type(screen.getByLabelText('Password'), 'hunter2-hunter2')
    await user.click(screen.getByTestId('login-submit'))
    await waitFor(() => expect(mockToast.warning).toHaveBeenCalledWith('Nothing was filled on the page', { description: 'Password: @e6 is not visible' }))
  })

  it('submits from the keyboard with Enter, never declining', async () => {
    const user = userEvent.setup()
    contextIs({ fields: [CONTEXT.fields[0]] })
    render(<LoginRequestItem {...props({ fields: [{ kind: 'username', label: 'Username or email address' }] })} />)
    const username = await ready()
    expect(screen.getByTestId('login-submit')).toHaveTextContent('Continue')
    await user.type(username, 'octocat@example.com{Enter}')
    await waitFor(() => expect(posted('/fill-login')).toHaveLength(1))
    // Enter submits the form; it must never press Decline, which sits beside it.
    expect(posted('/complete-login')).toEqual([])
  })

  it('keeps the form open with the error when the fill fails, and lets the user retry', async () => {
    const user = userEvent.setup()
    routes[`${BASE}/fill-login`] = () => json(502, { error: 'The browser is unavailable' })
    contextIs({ fields: [CONTEXT.fields[1]] })
    // Whose password it is was entered on the previous step: nothing more to ask to save it.
    routes[`${BASE}/login-request/vault?toolUseId=tu-1`] = () => json(200, { site: 'github.com', otherMembers: 0, identity: 'octocat', accounts: [], providerAccounts: [], providers: [] })
    const onComplete = vi.fn()
    render(<LoginRequestItem {...props({ onComplete, fields: [{ kind: 'password', label: 'Password' }] })} />)
    const password = await ready()
    await user.type(password, 'hunter2-hunter2')
    await user.click(screen.getByTestId('login-submit'))
    expect(await screen.findByTestId('login-error')).toHaveTextContent('The browser is unavailable')
    expect(onComplete).not.toHaveBeenCalled()
    expect(password).toHaveValue('hunter2-hunter2')

    routes[`${BASE}/fill-login`] = () => json(200, { success: true, filled: 1, failed: 0, submitted: true, problems: [] })
    await user.click(screen.getByTestId('login-submit'))
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
  })

  it('says why the form cannot be used when the browser could not use the agent\'s fields', async () => {
    contextIs(() => json(409, {
      error: 'The browser could not locate the sign-in fields',
      problems: ['@e6 is <input type=email>; a password goes into a password input'],
    }))
    render(<LoginRequestItem {...props()} />)
    expect(await screen.findByTestId('login-unavailable')).toHaveTextContent('@e6 is <input type=email>')
    expect(screen.getByTestId('login-submit')).toBeDisabled()
    await userEvent.setup().click(screen.getByTestId('login-other-ways'))
    expect(screen.getByTestId('login-take-over')).not.toBeDisabled()
  })

  it('offers no way in, not even by hand, when the fields are on this app\'s own page', async () => {
    contextIs(() => json(409, {
      error: 'This sign-in form is for this app itself',
      reason: 'this_app',
      problems: ['The fields are on http://host.docker.internal:47891, this app\'s own address: the agent\'s browser is not signed in to it.'],
    }))
    render(<LoginRequestItem {...props()} />)
    expect(await screen.findByTestId('login-unavailable')).toHaveTextContent('this app\'s own address')
    expect(screen.queryByTestId('login-take-over')).toBeNull()
    expect(screen.queryByTestId('login-other-ways')).toBeNull()
    expect(screen.getByTestId('login-submit')).toBeDisabled()
    expect(screen.getByTestId('login-decline')).not.toBeDisabled()
  })

  it('lets the user sign in on the page instead, then tells the agent they are done', async () => {
    const user = userEvent.setup()
    const onComplete = vi.fn()
    render(<LoginRequestItem {...props({ onComplete })} />)
    await ready()
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(screen.getByTestId('login-take-over'))
    expect(screen.getByTestId('login-manual')).toHaveTextContent('Sign in directly in the browser view on github.com')
    expect(screen.getByTestId('login-manual')).toHaveTextContent('not hidden from the agent')
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByTestId('login-ways-list')).toBeInTheDocument()
    await user.click(screen.getByTestId('login-take-over'))
    await user.click(screen.getByTestId('login-manual-done'))
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(posted('/complete-login')).toEqual([{ toolUseId: 'tu-1', action: 'manual' }])
    expect(posted('/fill-login')).toEqual([])
  })

  it('exits this session’s voice mode when the header X declines the sign-in', async () => {
    const user = userEvent.setup()
    const onComplete = vi.fn()
    render(<LoginRequestItem {...props({ onComplete })} />)
    await screen.findByText('Sign in to github.com')
    expect(screen.queryByTestId('request-stop-session')).toBeNull()
    const exit = vi.fn()
    const unregister = registerVoiceModeExit('s-1', exit)
    try {
      await user.click(screen.getByTestId('login-decline'))
      expect(exit).toHaveBeenCalledOnce()
    } finally {
      unregister()
    }
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(posted('/complete-login')).toEqual([{ toolUseId: 'tu-1', action: 'decline' }])
    expect(posted('/messages')).toEqual([])
    expect(screen.getByTestId('login-request-completed')).toHaveAttribute('data-status', 'declined')
  })

  it('shows an answer given elsewhere as already answered', async () => {
    const user = userEvent.setup()
    routes[`${BASE}/complete-login`] = () => json(200, { success: true, alreadySettled: true })
    const onComplete = vi.fn()
    render(<LoginRequestItem {...props({ onComplete })} />)
    await ready()
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(screen.getByTestId('login-take-over'))
    await user.click(screen.getByTestId('login-manual-done'))
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(screen.getByTestId('login-request-completed')).toHaveAttribute('data-status', 'settled')
  })

  it('offers a saved login under the other ways when the page asks for nothing else, and settles the request when one is filled', async () => {
    const user = userEvent.setup()
    const onComplete = vi.fn()
    contextIs({ fields: CONTEXT.fields.slice(0, 2) })
    render(<LoginRequestItem {...props({ onComplete, fields: props().fields.slice(0, 2) })} />)
    await ready()
    expect(screen.queryByTestId('credential-picker')).toBeNull()
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(await screen.findByTestId('credential-suggestion-opaque-1'))
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(posted('/fill-login-credential')).toEqual([{ toolUseId: 'tu-1', credentialId: 'opaque-1', save: true }])
    expect(posted('/fill-login')).toEqual([])
  })

  it('lets the user turn off saving beside Fill when arriving directly from the saved accounts', async () => {
    const user = userEvent.setup()
    contextIs({ fields: CONTEXT.fields.slice(0, 1) })
    routes[`${BASE}/login-request/vault?toolUseId=tu-1`] = () => json(200, {
      ...EMPTY_VAULT, accounts: [{ id: 'acc-1', username: 'hubot', label: null, parts: ['password'], via: null, granted: true }],
    })
    render(<LoginRequestItem {...props()} />)
    await screen.findByTestId('login-vault-accounts')
    await user.click(screen.getByTestId('login-other-ways'))
    const picker = within(await screen.findByTestId('credential-picker'))
    expect(picker.getByText(/Saves the selected username and password/)).toBeVisible()
    const save = picker.getByRole('switch', { name: 'Securely save in Gamut Vault' })
    expect(save).toBeChecked()
    await user.click(save)
    expect(save).toHaveAccessibleDescription(/The agent can see your username even when saving is off/)
    await user.click(screen.getByTestId('login-ways-back'))
    await user.click(screen.getByTestId('login-other-ways'))
    expect(await screen.findByRole('switch')).not.toBeChecked()
    await user.click(screen.getByTestId('credential-suggestion-opaque-1'))
    expect(posted('/fill-login-credential')).toEqual([{ toolUseId: 'tu-1', credentialId: 'opaque-1' }])
  })

  it('shows who can use a password-manager login before saving it on a shared agent', async () => {
    const user = userEvent.setup()
    contextIs({ fields: CONTEXT.fields.slice(0, 1) })
    routes[`${BASE}/login-request/vault?toolUseId=tu-1`] = () => json(200, { ...EMPTY_VAULT, otherMembers: 2 })
    render(<LoginRequestItem {...props()} />)
    await ready()
    await user.click(screen.getByTestId('login-other-ways'))
    const picker = within(await screen.findByTestId('credential-picker'))
    expect(picker.getByRole('switch')).not.toBeChecked()
    await user.click(picker.getByRole('switch'))
    expect(picker.getByText(/2 other people can use this agent/)).toBeVisible()
    await user.click(picker.getByTestId('credential-suggestion-opaque-1'))
    expect(posted('/fill-login-credential')).toEqual([{ toolUseId: 'tu-1', credentialId: 'opaque-1', save: true, sharedAgentAcknowledged: true }])
  })

  it('can interrupt the turn independently while a password-manager fill is pending', async () => {
    const user = userEvent.setup()
    let release!: () => void
    contextIs({ fields: CONTEXT.fields.slice(0, 1) })
    routes[`${BASE}/fill-login-credential`] = () => new Promise((resolve) => {
      release = () => resolve(json(200, { success: true, alreadySettled: true }))
    })
    routes[`${BASE}/interrupt`] = () => json(200, { success: true })
    render(<LoginRequestItem {...props()} />)
    await ready()
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(await screen.findByTestId('credential-suggestion-opaque-1'))
    expect(screen.getByRole('switch')).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Stop session' }))
    await waitFor(() => expect(posted('/interrupt')).toEqual([{ scope: 'turn' }]))
    expect(posted('/complete-login')).toEqual([])
    release()
    await screen.findByTestId('login-request-completed')
  })

  it('keeps a password-manager fill error with the picker and lets the user retry', async () => {
    const user = userEvent.setup()
    contextIs({ fields: CONTEXT.fields.slice(0, 2) })
    routes[`${BASE}/fill-login-credential`] = () => json(409, { error: 'The saved login is no longer available.' })
    render(<LoginRequestItem {...props()} />)
    await ready()
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(await screen.findByTestId('credential-suggestion-opaque-1'))
    expect(within(screen.getByTestId('credential-picker')).getByRole('alert')).toHaveTextContent('The saved login is no longer available.')
    await user.click(screen.getByTestId('login-ways-back'))
    expect(screen.queryByRole('alert')).toBeNull()
    routes[`${BASE}/fill-login-credential`] = () => json(200, { success: true, filled: 2, failed: 0, submitted: true, problems: [] })
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(await screen.findByTestId('credential-suggestion-opaque-1'))
    expect(await screen.findByTestId('login-request-completed')).toHaveAttribute('data-status', 'filled')
  })

  it('shows a saved login sent after the request was answered elsewhere as already answered, not as a failed fill', async () => {
    const user = userEvent.setup()
    routes[`${BASE}/fill-login-credential`] = () => json(200, { success: true, alreadySettled: true })
    const onComplete = vi.fn()
    contextIs({ fields: CONTEXT.fields.slice(0, 2) })
    render(<LoginRequestItem {...props({ onComplete, fields: props().fields.slice(0, 2) })} />)
    await ready()
    await user.click(screen.getByTestId('login-other-ways'))
    await user.click(await screen.findByTestId('credential-suggestion-opaque-1'))
    await waitFor(() => expect(onComplete).toHaveBeenCalled())
    expect(screen.getByTestId('login-request-completed')).toHaveAttribute('data-status', 'settled')
    expect(mockToast.warning).not.toHaveBeenCalled()
  })

  it('offers no saved login when the page also asks for a code', async () => {
    render(<LoginRequestItem {...props()} />)
    await ready()
    await userEvent.setup().click(screen.getByTestId('login-other-ways'))
    expect(screen.queryByTestId('credential-picker')).not.toBeInTheDocument()
  })

  it('shows no form to read-only viewers, and reads nothing for them', async () => {
    render(<LoginRequestItem {...props({ readOnly: true })} />)
    expect(await screen.findByText('Sign in')).toBeInTheDocument()
    expect(screen.queryByTestId('login-form')).not.toBeInTheDocument()
    expect(mockApiFetch).not.toHaveBeenCalled()
  })
})
