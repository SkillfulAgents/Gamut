// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { UserSettingsData } from './use-user-settings'
import { useReportBrowserTimezone } from './use-report-browser-timezone'

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mockApiFetch }))

const REPORT_PATH = '/api/user-settings/browser-timezone'

/** Settings whose zone the server has not settled yet, as a first read answers them. */
function unsettledIn(timezone: string | undefined): UserSettingsData {
  return { theme: 'dark', timezone, timezoneInitialized: false } as UserSettingsData
}

function settledIn(timezone: string): UserSettingsData {
  return { theme: 'dark', timezone, timezoneInitialized: true } as UserSettingsData
}

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body }
}

function browserIsIn(timeZone: string): void {
  const resolved = Intl.DateTimeFormat().resolvedOptions()
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...resolved, timeZone })
}

/** What the server answers: the settings on a GET, `afterReport` to the report. */
function serverAnswers(stored: UserSettingsData, afterReport: UserSettingsData | 'fails' | 'rejects') {
  mockApiFetch.mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return jsonResponse(stored)
    if (afterReport === 'rejects') throw new Error('offline')
    if (afterReport === 'fails') return jsonResponse({ error: 'nope' }, false)
    return jsonResponse(afterReport)
  })
}

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = renderHook(() => useReportBrowserTimezone(), { wrapper })
  return { queryClient, ...view }
}

const reports = () =>
  mockApiFetch.mock.calls.filter(([path, init]) => path === REPORT_PATH && (init as RequestInit).method === 'POST')
const cachedTimezone = (queryClient: QueryClient) =>
  queryClient.getQueryData<UserSettingsData>(['user-settings'])?.timezone

/** Long enough for the settings to load and any report to have gone out. */
async function settled(queryClient: QueryClient) {
  await waitFor(() => expect(queryClient.getQueryData(['user-settings'])).toBeDefined())
  await waitFor(() => expect(queryClient.isMutating()).toBe(0))
}

beforeEach(() => {
  vi.clearAllMocks()
  browserIsIn('Europe/Berlin')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useReportBrowserTimezone', () => {
  it('reports the browser’s zone while the person’s is not settled, and shows what the server kept', async () => {
    serverAnswers(unsettledIn('UTC'), settledIn('Europe/Berlin'))
    const { queryClient } = setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
    const [, init] = reports()[0] as [string, RequestInit]
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(JSON.parse(init.body as string)).toEqual({ timezone: 'Europe/Berlin' })
    await waitFor(() => expect(cachedTimezone(queryClient)).toBe('Europe/Berlin'))
  })

  it('reports when no zone is stored', async () => {
    serverAnswers(unsettledIn(undefined), settledIn('Europe/Berlin'))
    setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
  })

  it('reports a zone that is already the stored one, so the server can settle it', async () => {
    serverAnswers(unsettledIn('Europe/Berlin'), settledIn('Europe/Berlin'))
    setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
  })

  it('reports nothing once the zone is settled, though the browser is in another', async () => {
    serverAnswers(settledIn('America/New_York'), settledIn('America/New_York'))
    const { queryClient } = setup()

    await settled(queryClient)
    expect(reports()).toHaveLength(0)
  })

  it('reports nothing to a server that does not say whether the zone is settled', async () => {
    serverAnswers({ theme: 'dark', timezone: 'UTC' } as UserSettingsData, settledIn('Europe/Berlin'))
    const { queryClient } = setup()

    await settled(queryClient)
    expect(reports()).toHaveLength(0)
  })

  it('reports nothing before the settings have loaded', async () => {
    let answer: (response: unknown) => void = () => {}
    mockApiFetch.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? Promise.resolve(jsonResponse(settledIn('Europe/Berlin')))
        : new Promise((resolve) => { answer = resolve }))
    const { rerender } = setup()

    rerender()
    await Promise.resolve()
    expect(reports()).toHaveLength(0)

    answer(jsonResponse(unsettledIn('UTC')))
    await waitFor(() => expect(reports()).toHaveLength(1))
  })

  it('reports once: later changes to the settings send nothing more', async () => {
    serverAnswers(unsettledIn('UTC'), settledIn('Europe/Berlin'))
    const { queryClient, rerender } = setup()
    await waitFor(() => expect(reports()).toHaveLength(1))
    await settled(queryClient)

    // The person picks another zone in this window.
    queryClient.setQueryData(['user-settings'], settledIn('America/New_York'))
    rerender()
    await settled(queryClient)

    expect(reports()).toHaveLength(1)
    expect(cachedTimezone(queryClient)).toBe('America/New_York')
  })

  it.each(['fails', 'rejects'] as const)('says nothing when the report %s, and does not try again', async (outcome) => {
    serverAnswers(unsettledIn('UTC'), outcome)
    const { queryClient, rerender, result } = setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
    await settled(queryClient)
    rerender()
    // A read that still says the zone is not settled.
    await queryClient.invalidateQueries({ queryKey: ['user-settings'] })
    await settled(queryClient)

    expect(result.current).toBeUndefined()
    // The app's query client toasts a failed mutation unless it opts out.
    expect(queryClient.getMutationCache().getAll().map((mutation) => mutation.options.meta))
      .toEqual([{ skipGlobalErrorToast: true }])
    expect(reports()).toHaveLength(1)
    expect(cachedTimezone(queryClient)).toBe('UTC')
  })
})
