// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { UserSettingsData } from './use-user-settings'
import { useReportBrowserTimezone } from './use-report-browser-timezone'

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mockApiFetch }))

const REPORT_PATH = '/api/user-settings/browser-timezone'

function settingsIn(timezone: string | undefined): UserSettingsData {
  return { theme: 'dark', timezone } as UserSettingsData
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
  it('reports the browser’s zone when the stored one differs, and shows what the server kept', async () => {
    serverAnswers(settingsIn('UTC'), settingsIn('Europe/Berlin'))
    const { queryClient } = setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
    const [, init] = reports()[0] as [string, RequestInit]
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(JSON.parse(init.body as string)).toEqual({ timezone: 'Europe/Berlin' })
    await waitFor(() => expect(cachedTimezone(queryClient)).toBe('Europe/Berlin'))
  })

  it('reports when no zone is stored', async () => {
    serverAnswers(settingsIn(undefined), settingsIn('Europe/Berlin'))
    setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
  })

  it('reports nothing when the stored zone is the browser’s', async () => {
    serverAnswers(settingsIn('Europe/Berlin'), settingsIn('Europe/Berlin'))
    const { queryClient } = setup()

    await settled(queryClient)
    expect(reports()).toHaveLength(0)
  })

  it('reports nothing before the settings have loaded', async () => {
    let answer: (response: unknown) => void = () => {}
    mockApiFetch.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? Promise.resolve(jsonResponse(settingsIn('Europe/Berlin')))
        : new Promise((resolve) => { answer = resolve }))
    const { rerender } = setup()

    rerender()
    await Promise.resolve()
    expect(reports()).toHaveLength(0)

    answer(jsonResponse(settingsIn('UTC')))
    await waitFor(() => expect(reports()).toHaveLength(1))
  })

  it('reports once a page load: a zone the person chose stays, and is not asked about again', async () => {
    // The server keeps a chosen zone, so the stored one still differs after the report.
    serverAnswers(settingsIn('Asia/Tokyo'), settingsIn('Asia/Tokyo'))
    const { queryClient, rerender } = setup()
    await waitFor(() => expect(reports()).toHaveLength(1))
    await settled(queryClient)

    // A later change to the settings, in this window or read from the server.
    queryClient.setQueryData(['user-settings'], settingsIn('America/New_York'))
    rerender()
    await queryClient.invalidateQueries({ queryKey: ['user-settings'] })
    await settled(queryClient)

    expect(reports()).toHaveLength(1)
    expect(cachedTimezone(queryClient)).toBe('Asia/Tokyo')
  })

  it.each(['fails', 'rejects'] as const)('says nothing when the report %s, and does not try again', async (outcome) => {
    serverAnswers(settingsIn('UTC'), outcome)
    const { queryClient, rerender, result } = setup()

    await waitFor(() => expect(reports()).toHaveLength(1))
    await settled(queryClient)
    rerender()
    await settled(queryClient)

    expect(result.current).toBeUndefined()
    // The app's query client toasts a failed mutation unless it opts out.
    expect(queryClient.getMutationCache().getAll().map((mutation) => mutation.options.meta))
      .toEqual([{ skipGlobalErrorToast: true }])
    expect(reports()).toHaveLength(1)
    expect(cachedTimezone(queryClient)).toBe('UTC')
  })
})
