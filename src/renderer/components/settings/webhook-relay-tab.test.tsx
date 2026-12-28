// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WEBHOOK_RELAY_SETTINGS_QUERY_KEY } from '@renderer/hooks/use-webhook-relay'
import { apiFetch } from '@renderer/lib/api'
import type { WebhookRelaySettingsResponse, WebhookRelayUrlTestResult } from '@shared/lib/webhook-relay/settings-schema'
import { WebhookRelayTab } from './webhook-relay-tab'

vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))
const env = vi.hoisted(() => ({ isAuthMode: true, canTest: true }))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: env.isAuthMode }) }))
vi.mock('@renderer/lib/capabilities', () => ({ canTestWebhookUrl: () => env.canTest }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const mockApiFetch = vi.mocked(apiFetch)

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function platformState(): WebhookRelaySettingsResponse {
  return {
    status: { kind: 'platform', available: true, unavailableReason: null, transport: 'realtime', lastClaimAt: null },
    lastError: null,
    provider: 'platform',
    source: 'default',
    configError: null,
    local: { publicUrl: null },
    platform: { configured: true, connected: true },
    dependents: { webhookTriggers: 2, integrations: 1 },
  }
}

function localState(publicUrl = 'https://hooks.example.test'): WebhookRelaySettingsResponse {
  return {
    ...platformState(),
    status: { kind: 'local', available: true, unavailableReason: null, transport: 'direct', lastClaimAt: '2026-12-10T10:00:00.000Z' },
    provider: 'local',
    source: 'settings',
    local: { publicUrl },
  }
}

let state: WebhookRelaySettingsResponse
let saved: unknown[]
let testResult: WebhookRelayUrlTestResult

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><WebhookRelayTab /></QueryClientProvider>)
  return () => client.invalidateQueries({ queryKey: WEBHOOK_RELAY_SETTINGS_QUERY_KEY })
}

beforeEach(() => {
  env.isAuthMode = true
  env.canTest = true
  state = platformState()
  saved = []
  testResult = { ok: true, url: 'https://hooks.example.test/hooks/_probe', latencyMs: 42 }
  mockApiFetch.mockReset()
  mockApiFetch.mockImplementation(async (path, init) => {
    if (path === '/api/webhook-relay/settings' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      saved.push(body)
      if (body.provider === 'local' && !body.publicUrl) return json({ error: 'This host receiving webhooks needs the public URL that reaches it' }, 400)
      state = body.provider === 'local' ? localState(body.publicUrl) : { ...platformState(), provider: body.provider, source: 'settings' }
      return json(state)
    }
    if (path === '/api/webhook-relay/settings') return json(state)
    if (path === '/api/webhook-relay/test') return json(testResult)
    throw new Error(`unexpected ${path}`)
  })
})

describe('WebhookRelayTab', () => {
  it('shows which relay is in use and that webhooks arrive', async () => {
    renderTab()
    expect(await screen.findByTestId('webhook-relay-status-pill')).toHaveTextContent('On · Gamut Platform')
    expect(screen.getByTestId('webhook-relay-status-text')).toHaveTextContent('Receiving through the Gamut platform')
    expect(screen.getByTestId('webhook-relay-provider-platform')).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByTestId('webhook-relay-public-url')).toBeNull()
    expect(screen.getByTestId('webhook-relay-save')).toBeDisabled()
  })

  it('switches to this host after confirming what stops receiving', async () => {
    renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-provider-local'))
    expect(screen.getByTestId('webhook-relay-provider-help')).toHaveTextContent('Webhooks go straight to this host')
    fireEvent.change(screen.getByLabelText('Public URL'), { target: { value: 'https://hooks.example.test' } })
    fireEvent.click(screen.getByTestId('webhook-relay-save'))

    expect(await screen.findByTestId('webhook-relay-confirm-text')).toHaveTextContent('2 webhook triggers and 1 integration have webhook URLs from the current relay')
    expect(saved).toEqual([])
    fireEvent.click(screen.getByTestId('webhook-relay-confirm'))

    await waitFor(() => expect(saved).toEqual([{ provider: 'local', publicUrl: 'https://hooks.example.test' }]))
    expect(await screen.findByTestId('webhook-relay-status-pill')).toHaveTextContent('On · This host')
    expect(screen.getByTestId('webhook-relay-public-url')).toHaveTextContent('https://hooks.example.test/hooks/…')
  })

  it('refreshes status without losing edits and follows saved settings again after Cancel', async () => {
    const refetch = renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-provider-local'))
    fireEvent.change(screen.getByLabelText('Public URL'), { target: { value: 'https://draft.example.test' } })

    state = { ...state, status: { ...state.status, transport: 'polling' } }
    await refetch()
    await screen.findByText(/checking for new webhooks every 30 seconds/)
    expect(screen.getByTestId('webhook-relay-provider-local')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByLabelText('Public URL')).toHaveValue('https://draft.example.test')
    expect(screen.getByTestId('webhook-relay-save')).toBeEnabled()

    fireEvent.click(screen.getByTestId('webhook-relay-cancel'))
    state = localState()
    await refetch()
    expect(await screen.findByLabelText('Public URL')).toHaveValue('https://hooks.example.test')
    expect(screen.getByTestId('webhook-relay-save')).toBeDisabled()
  })

  it('keeps the warning and submits the original choice when settings refresh during confirmation', async () => {
    const refetch = renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-provider-local'))
    fireEvent.change(screen.getByLabelText('Public URL'), { target: { value: 'https://draft.example.test' } })
    fireEvent.click(screen.getByTestId('webhook-relay-save'))
    await screen.findByTestId('webhook-relay-confirm-text')

    state = { ...localState(), dependents: { webhookTriggers: 0, integrations: 0 } }
    await refetch()
    await screen.findByTestId('webhook-relay-public-url')
    expect(screen.getByTestId('webhook-relay-confirm-text')).toHaveTextContent('2 webhook triggers and 1 integration')
    expect(saved).toEqual([])
    fireEvent.click(screen.getByTestId('webhook-relay-confirm'))
    await waitFor(() => expect(saved).toEqual([{ provider: 'local', publicUrl: 'https://draft.example.test' }]))
    await waitFor(() => expect(screen.getByTestId('webhook-relay-public-url')).toHaveTextContent('https://draft.example.test/hooks/…'))
    expect(screen.getByTestId('webhook-relay-save')).toBeDisabled()
  })

  it('saves without asking when nothing depends on the relay', async () => {
    state = { ...platformState(), dependents: { webhookTriggers: 0, integrations: 0 } }
    renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-provider-none'))
    fireEvent.click(screen.getByTestId('webhook-relay-save'))
    await waitFor(() => expect(saved).toEqual([{ provider: 'none' }]))
    expect(screen.queryByTestId('webhook-relay-confirm-text')).toBeNull()
  })

  it('puts an unsaved change back on Cancel', async () => {
    renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-provider-none'))
    fireEvent.click(screen.getByTestId('webhook-relay-cancel'))
    expect(screen.getByTestId('webhook-relay-provider-platform')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('webhook-relay-save')).toBeDisabled()
  })

  it('tests the public URL and says what answered', async () => {
    state = localState()
    renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-test'))
    expect(await screen.findByTestId('webhook-relay-test-result')).toHaveTextContent('The public URL reaches this host (42 ms).')

    testResult = { ok: false, url: 'https://hooks.example.test/hooks/_probe', reason: 'unexpected_status', detail: 'The URL answered HTTP 530.' }
    fireEvent.click(screen.getByTestId('webhook-relay-test'))
    await waitFor(() => expect(screen.getByTestId('webhook-relay-test-result')).toHaveTextContent('The URL answered HTTP 530.'))
  })

  it('says why webhooks do not arrive', async () => {
    state = { ...localState(), status: { kind: 'local', available: false, unavailableReason: 'stopped', transport: 'idle', lastClaimAt: null } }
    renderTab()
    expect(await screen.findByTestId('webhook-relay-status-pill')).toHaveTextContent('Off')
    expect(screen.getByTestId('webhook-relay-status-text')).toHaveTextContent('The relay is not running.')
  })

  it('offers no URL test where the server can\'t fetch its own address', async () => {
    env.canTest = false
    state = localState()
    renderTab()
    expect(await screen.findByTestId('webhook-relay-public-url')).toHaveTextContent('https://hooks.example.test/hooks/…')
    expect(screen.queryByTestId('webhook-relay-test')).toBeNull()
  })

  it.each([[true, false], [false, true]])('warns that the address opens the whole workspace when it has no sign-in (sign-in: %s)', async (isAuthMode, warns) => {
    env.isAuthMode = isAuthMode
    state = localState()
    renderTab()
    await screen.findByLabelText('Public URL')
    const warning = screen.queryByTestId('webhook-relay-no-sign-in')
    if (warns) expect(warning).toHaveTextContent('forward only /hooks/')
    else expect(warning).toBeNull()
  })

  it('locks the choice the deployment\'s environment makes', async () => {
    state = { ...localState(), source: 'environment' }
    renderTab()
    expect(await screen.findByTestId('webhook-relay-locked')).toHaveTextContent('WEBHOOK_RELAY_PROVIDER')
    for (const option of within(screen.getByTestId('webhook-relay-choice')).getAllByRole('radio')) expect(option).toBeDisabled()
    expect(screen.getByLabelText('Public URL')).toBeDisabled()
    expect(screen.queryByTestId('webhook-relay-save')).toBeNull()
  })

  it.each([
    ['https://agents.example.test', 'https://agents.example.test'],
    // Likely a private address, which senders can't reach.
    ['http://localhost:47891', ''],
  ])('starts from the address the page is open at when it is an HTTPS one: %s', async (origin, expected) => {
    vi.stubGlobal('location', { origin })
    try {
      renderTab()
      fireEvent.click(await screen.findByTestId('webhook-relay-provider-local'))
      expect(screen.getByLabelText('Public URL')).toHaveValue(expected)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows what the server refused', async () => {
    const { toast } = await import('sonner')
    state = { ...platformState(), dependents: { webhookTriggers: 0, integrations: 0 } }
    renderTab()
    fireEvent.click(await screen.findByTestId('webhook-relay-provider-local'))
    fireEvent.click(screen.getByTestId('webhook-relay-save'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This host receiving webhooks needs the public URL that reaches it'))
  })
})
