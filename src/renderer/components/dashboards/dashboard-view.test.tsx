// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DashboardHeaderProvider } from '@renderer/context/dashboard-header-context'
import { DASHBOARD_CONTEXT_MENU_TYPE } from '@shared/lib/dashboard-inspect-schema'
import { DashboardHeaderActions } from './dashboard-header-actions'
import { DashboardView } from './dashboard-view'
import { DASHBOARD_WAIT_BOUND_MS } from './dashboard-view-state'

const mocks = vi.hoisted(() => ({
  agentSlug: 'agent',
  agentStatus: 'running',
  refetchedAgentStatus: 'running',
  dashboardStatus: 'crashed',
  dashboardDescription: '',
  dashboardStartupPhase: undefined as undefined | 'installing-dependencies' | 'starting-server',
  dashboardFirstRun: undefined as boolean | undefined,
  start: {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    isError: false,
    error: null,
  },
  stop: {
    mutateAsync: vi.fn(),
    isPending: false,
  },
  refetchAgent: vi.fn(),
  openDashboardExternal: vi.fn(),
  apiFetch: vi.fn(),
  canUse: true,
  createSession: {
    mutateAsync: vi.fn(),
  },
  navigate: vi.fn(),
  inspect: vi.fn(),
  toastSuccess: vi.fn(),
  track: vi.fn(),
  // A new track function, as when analytics finishes loading after the view opened.
  trackIdentity: 0,
  pointing: { drawsAtAnchors: false } as Record<string, unknown>,
  pointingOptions: null as Record<string, unknown> | null,
  cursors: { sharesPointer: false, drawsAtAnchors: false } as Record<string, unknown>,
  cursorsOptions: null as Record<string, unknown> | null,
  closeRequest: vi.fn(),
  recordAnchor: vi.fn(),
}))

vi.mock('@renderer/hooks/use-sessions', () => ({
  useCreateSession: () => mocks.createSession,
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
}))

vi.mock('@renderer/hooks/use-voice-input', () => ({
  useVoiceInput: () => ({
    isRecording: false,
    isConnecting: false,
    isFinalizing: false,
    isSupported: false,
    error: null,
    clearError: () => {},
    startRecording: async () => {},
    stopRecording: async () => undefined,
  }),
  useIsVoiceConfigured: () => false,
}))

vi.mock('@renderer/components/ui/voice-input-button', () => ({
  VoiceInputButton: () => null,
  VoiceInputError: () => null,
}))

vi.mock('sonner', () => ({
  toast: { success: (...args: unknown[]) => mocks.toastSuccess(...args) },
}))

// What is drawn at the dashboard's elements has its own tests (./pointing); here it is off,
// except for what this view hands it and takes from it.
vi.mock('./pointing/use-dashboard-pointing', () => ({
  useDashboardPointing: (options: Record<string, unknown>) => {
    mocks.pointingOptions = options
    return { ...mocks.pointing, closeRequest: mocks.closeRequest, overlays: null }
  },
}))
// Teammates' cursors have their own tests too (./cursors); here they are off, as in a one-person install.
vi.mock('./cursors/use-dashboard-cursors', () => ({
  useDashboardCursors: (options: Record<string, unknown>) => {
    mocks.cursorsOptions = options
    return { overlay: null, ...mocks.cursors }
  },
}))
vi.mock('./pointing/use-dashboard-requests', () => ({
  recordDashboardCommentAnchor: (...args: unknown[]) => mocks.recordAnchor(...args),
}))

vi.mock('./comments/dashboard-frame', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comments/dashboard-frame')>()),
  inspectDashboard: (...args: unknown[]) => mocks.inspect(...args),
}))

vi.mock('@renderer/hooks/use-agents', () => ({
  useAgent: () => ({
    data: {
      slug: mocks.agentSlug,
      status: mocks.agentStatus,
    },
    refetch: mocks.refetchAgent,
  }),
  useStartAgent: () => mocks.start,
  useStopAgent: () => mocks.stop,
}))

vi.mock('@renderer/hooks/use-artifacts', () => ({
  useArtifacts: () => ({
    data: [{
      slug: 'dashboard',
      name: 'Dashboard',
      description: mocks.dashboardDescription,
      status: mocks.dashboardStatus,
      port: 0,
      startupPhase: mocks.dashboardStartupPhase,
      firstRun: mocks.dashboardFirstRun,
    }],
  }),
}))

vi.mock('@renderer/context/analytics-context', () => ({
  useAnalyticsTracking: () => ({ track: mocks.trackIdentity ? (...args: unknown[]) => mocks.track(...args) : mocks.track }),
}))

vi.mock('@renderer/hooks/use-keep-alive', () => ({
  useKeepAlive: vi.fn(),
}))

vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({
    canUseAgent: () => mocks.canUse,
  }),
}))

vi.mock('@renderer/components/dashboards/add-to-dock-dialog', () => ({
  AddToDockDialog: () => null,
}))

vi.mock('@renderer/components/dashboards/pending-agent-reviews', () => ({
  PendingAgentReviews: ({ readOnly }: { readOnly?: boolean }) => <div data-testid="pending-agent-reviews" data-read-only={String(!!readOnly)} />,
}))

vi.mock('@renderer/lib/env', () => ({
  getApiBaseUrl: () => '',
  getPlatform: () => 'web',
  isElectron: () => false,
  openDashboardExternal: mocks.openDashboardExternal,
}))

vi.mock('@renderer/lib/dashboard-utils', () => ({
  openDashboardExternal: vi.fn(),
}))

vi.mock('@renderer/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))

vi.mock('@renderer/lib/perf', () => ({
  useRenderTracker: vi.fn(),
}))

function DashboardHarness({ agentSlug = 'agent' }: { agentSlug?: string }) {
  return (
    <DashboardHeaderProvider>
      <DashboardHeaderActions agentSlug={agentSlug} dashboardSlug="dashboard" />
      <DashboardView agentSlug={agentSlug} dashboardSlug="dashboard" />
    </DashboardHeaderProvider>
  )
}

function renderDashboard(agentSlug = 'agent') {
  return render(<DashboardHarness agentSlug={agentSlug} />)
}

describe('DashboardView restart', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.trackIdentity = 0
    mocks.start.isError = false
    mocks.agentSlug = 'agent'
    mocks.agentStatus = 'running'
    mocks.refetchedAgentStatus = 'running'
    mocks.dashboardStatus = 'crashed'
    mocks.dashboardDescription = ''
    mocks.dashboardStartupPhase = undefined
    mocks.dashboardFirstRun = undefined
    mocks.canUse = true
    mocks.start.mutateAsync.mockResolvedValue({})
    mocks.refetchAgent.mockImplementation(async () => ({
      data: {
        slug: mocks.agentSlug,
        status: mocks.refetchedAgentStatus,
      },
    }))
    mocks.apiFetch.mockResolvedValue({ status: 200 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('wakes a sleeping agent on visibility return even when its cached status is stale', async () => {
    let visibilityState: DocumentVisibilityState = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    mocks.dashboardStatus = 'running'

    const view = renderDashboard()
    expect(mocks.start.mutate).not.toHaveBeenCalled()

    visibilityState = 'hidden'
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    // The visibility event can precede delivery of the stopped status. Keep
    // the rendered cache stale and let the foreground refetch discover sleep.
    mocks.refetchedAgentStatus = 'stopped'
    view.rerender(<DashboardHarness />)
    expect(mocks.start.mutate).not.toHaveBeenCalled()

    visibilityState = 'visible'
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))

    expect(mocks.refetchAgent).toHaveBeenCalledOnce()
    expect(mocks.start.mutate).toHaveBeenCalledOnce()
    expect(mocks.start.mutate).toHaveBeenCalledWith('agent')
  })

  it('does not undo auto-sleep while the dashboard tab remains hidden', () => {
    let visibilityState: DocumentVisibilityState = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    mocks.dashboardStatus = 'running'

    const view = renderDashboard()
    visibilityState = 'hidden'
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    mocks.agentStatus = 'stopped'
    mocks.dashboardStatus = 'stopped'
    view.rerender(<DashboardHarness />)

    expect(mocks.start.mutate).not.toHaveBeenCalled()
    expect(mocks.refetchAgent).not.toHaveBeenCalled()
  })

  it('does not auto-start a second time while a deliberate stop is pending', async () => {
    let finishStop: () => void = () => {}
    mocks.stop.mutateAsync.mockImplementation(
      () => new Promise<void>((resolve) => {
        finishStop = resolve
      }),
    )

    const view = renderDashboard()
    await userEvent.click(screen.getByRole('button', { name: 'Restart agent' }))

    expect(mocks.stop.mutateAsync).toHaveBeenCalledOnce()

    mocks.agentStatus = 'stopped'
    view.rerender(<DashboardHarness />)

    expect(mocks.start.mutate).not.toHaveBeenCalled()

    await act(async () => finishStop())

    expect(mocks.start.mutateAsync).toHaveBeenCalledOnce()
  })

  it.each([
    ['running', false, 'true'],
    ['crashed', false, 'true'],
    ['running', true, 'false'],
    ['crashed', true, 'false'],
  ])('on a %s dashboard, canUseAgent=%s shows the agent\'s requests with read-only=%s', (status, canUse, readOnly) => {
    mocks.dashboardStatus = status
    mocks.canUse = canUse
    renderDashboard()
    expect(screen.getByTestId('pending-agent-reviews')).toHaveAttribute('data-read-only', readOnly)
  })

  it('reports a sleeping agent\'s open once: opened, then ready when the page answers, under the agent id', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    mocks.agentStatus = 'stopped'
    mocks.dashboardStatus = 'stopped'

    const view = renderDashboard('Agent-display')
    expect(mocks.start.mutate).toHaveBeenCalledOnce()
    mocks.agentStatus = 'running'
    mocks.dashboardStatus = 'running'
    view.rerender(<DashboardHarness agentSlug="Agent-display" />)
    mocks.trackIdentity = 1
    view.rerender(<DashboardHarness agentSlug="Agent-display" />)
    expect(mocks.track.mock.calls).toEqual([['dashboard_opened', { agent_key: 'agent' }]])

    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.track.mock.calls.slice(1)).toEqual([
      ['dashboard_ready', { agent_key: 'agent', time_to_ready_ms: expect.any(Number), wake_attempted: true, attempt: 'open' }],
    ])
  })

  it('counts the wake as iOS does: a dashboard still starting is one, a serving or missing one is not', async () => {
    mocks.dashboardStatus = 'starting'
    const starting = renderDashboard()
    mocks.dashboardStatus = 'running'
    starting.rerender(<DashboardHarness />)
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.start.mutate).not.toHaveBeenCalled()
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ wake_attempted: true }))
    starting.unmount()

    renderDashboard()
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ wake_attempted: false }))

    render(<DashboardHeaderProvider><DashboardView agentSlug="agent" dashboardSlug="gone" /></DashboardHeaderProvider>)
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_failed', expect.objectContaining({ reason_code: 'not_found', wake_attempted: false }))
  })

  it('reports a failed start once, then measures a person\'s Retry and Refresh again, each tagged with how it began', async () => {
    mocks.agentStatus = 'stopped'
    mocks.start.isError = true
    const view = renderDashboard()
    view.rerender(<DashboardHarness />)
    expect(mocks.track.mock.calls.filter(([event]) => event === 'dashboard_failed')).toEqual([
      ['dashboard_failed', { agent_key: 'agent', reason_code: 'start_failed', duration_ms: expect.any(Number), wake_attempted: true, attempt: 'open' }],
    ])

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    mocks.start.isError = false
    mocks.agentStatus = 'running'
    // A list cached before the Retry can still say crashed: that is the open's outcome, not the retry's.
    mocks.dashboardStatus = 'crashed'
    view.rerender(<DashboardHarness />)
    mocks.dashboardStatus = 'running'
    view.rerender(<DashboardHarness />)
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ attempt: 'retry', wake_attempted: true }))

    await userEvent.click(screen.getByRole('button', { name: 'Refresh dashboard' }))
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ attempt: 'refresh', wake_attempted: false }))
    expect(mocks.track.mock.calls.filter(([event]) => event === 'dashboard_opened')).toHaveLength(1)
  })

  it('does not measure a Restart: it times the agent, not the dashboard', async () => {
    mocks.dashboardStatus = 'crashed'
    const view = renderDashboard()
    mocks.track.mockClear()
    await userEvent.click(screen.getByRole('button', { name: 'Restart agent' }))
    mocks.agentStatus = 'stopped'
    view.rerender(<DashboardHarness />)
    mocks.agentStatus = 'running'
    mocks.dashboardStatus = 'running'
    view.rerender(<DashboardHarness />)
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.track).not.toHaveBeenCalled()
  })

  it('times out an open that never settles, as when a viewer finds the agent asleep', () => {
    vi.useFakeTimers()
    try {
      mocks.agentStatus = 'stopped'
      mocks.canUse = false
      renderDashboard()
      act(() => { vi.advanceTimersByTime(DASHBOARD_WAIT_BOUND_MS - 1) })
      expect(mocks.track).not.toHaveBeenCalledWith('dashboard_failed', expect.anything())
      act(() => { vi.advanceTimersByTime(1) })
      expect(mocks.track).toHaveBeenLastCalledWith('dashboard_failed', {
        agent_key: 'agent', reason_code: 'timeout', duration_ms: DASHBOARD_WAIT_BOUND_MS, wake_attempted: true, attempt: 'open',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('times only an open on screen: hidden mid-open, left before an answer, or begun in a hidden tab', async () => {
    let visibilityState: DocumentVisibilityState = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState)
    mocks.dashboardStatus = 'running'
    let answer!: (res: { status: number }) => void
    mocks.apiFetch.mockImplementation(() => new Promise((resolve) => { answer = resolve }))

    const hidden = renderDashboard()
    visibilityState = 'hidden'
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => answer({ status: 200 }))
    hidden.unmount()

    visibilityState = 'visible'
    const gone = renderDashboard()
    fireEvent.load(document.querySelector('iframe')!)
    gone.unmount()
    await act(async () => answer({ status: 200 }))

    visibilityState = 'hidden'
    renderDashboard()
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => answer({ status: 200 }))

    // Each open counts; none was on screen until an outcome, so none is timed.
    expect(mocks.track.mock.calls.map(([event]) => event)).toEqual(['dashboard_opened', 'dashboard_opened', 'dashboard_opened'])
  })

  it('renders the first-run dependency installation state', () => {
    mocks.dashboardStatus = 'starting'
    mocks.dashboardStartupPhase = 'installing-dependencies'
    mocks.dashboardFirstRun = true

    renderDashboard()

    expect(screen.getByText('Preparing dashboard for first use…')).toBeInTheDocument()
    expect(screen.getByText('Installing dependencies. This only happens once.')).toBeInTheDocument()
  })

  it('shows a running dashboard without waiting for the iframe load event', () => {
    mocks.dashboardStatus = 'running'
    const frame = () => document.querySelector('iframe')
    const waiting = () => screen.queryByText('Waiting for dashboard…')

    const view = renderDashboard()
    expect(frame()).not.toBeNull()
    expect(waiting()).toBeNull()

    // The agent leaves running through a control outside this view.
    mocks.agentStatus = 'stopped'
    view.rerender(<DashboardHarness />)
    expect(frame()).toBeNull()

    mocks.agentStatus = 'running'
    view.rerender(<DashboardHarness />)

    expect(frame()).not.toBeNull()
    expect(waiting()).toBeNull()
  })

  it('shows the toolbar spinner until the first iframe document loads', async () => {
    mocks.dashboardStatus = 'running'
    renderDashboard()
    const frame = document.querySelector('iframe')!

    expect(screen.getByRole('button', { name: 'Loading dashboard' })).toBeDisabled()

    fireEvent.load(frame)
    // The load is only trusted once the async probe confirms it
    await act(async () => {})

    expect(screen.getByRole('button', { name: 'Refresh dashboard' })).not.toBeDisabled()
  })

  it('uses the canonical agent id for the mounted dashboard URL', () => {
    mocks.agentSlug = 'abc1234567'
    mocks.dashboardStatus = 'running'

    renderDashboard('My Agent-abc1234567')

    expect(document.querySelector('iframe')?.getAttribute('src')).toBe(
      '/api/agents/abc1234567/artifacts/dashboard/',
    )
  })

  it('shows refresh progress until the new iframe document loads', async () => {
    mocks.dashboardStatus = 'running'
    renderDashboard()
    const frame = document.querySelector('iframe')!
    fireEvent.load(frame)
    await act(async () => {})

    await userEvent.click(screen.getByRole('button', { name: 'Refresh dashboard' }))

    expect(screen.getByRole('button', { name: 'Refreshing dashboard' })).toBeDisabled()
    const fresh = document.querySelector('iframe')!
    expect(fresh).not.toBe(frame)

    fireEvent.load(fresh)
    await act(async () => {})

    expect(screen.getByRole('button', { name: 'Refresh dashboard' })).not.toBeDisabled()
  })

  it('refreshes the frame, as the Refresh button does, when the agent changes the dashboard while it is open', async () => {
    mocks.dashboardStatus = 'running'
    mocks.pointing = { drawsAtAnchors: false, changeSignal: null }
    renderDashboard()
    const first = document.querySelector('iframe')!
    // The frame is on its way to a page: nothing finished is being shown yet.
    expect(mocks.pointingOptions).toMatchObject({ frameReady: false })

    // The list arrives: where things stood when the dashboard opened is not news.
    mocks.pointing = { drawsAtAnchors: false, changeSignal: 100 }
    fireEvent.load(first)
    await act(async () => {})
    expect(document.querySelector('iframe')).toBe(first)
    expect(mocks.pointingOptions).toMatchObject({ frameReady: true })

    // The agent marks a change: a fresh frame, and no whole-page navigation.
    mocks.pointing = { drawsAtAnchors: false, changeSignal: 150 }
    fireEvent.load(first)
    await act(async () => {})
    const second = document.querySelector('iframe')!
    expect(second).not.toBe(first)
    expect(screen.getByRole('button', { name: 'Refreshing dashboard' })).toBeDisabled()
    expect(mocks.pointingOptions).toMatchObject({ frameReady: false })

    // The new page loads with nothing newer: it is not refreshed again.
    fireEvent.load(second)
    await act(async () => {})
    expect(document.querySelector('iframe')).toBe(second)
    expect(screen.getByRole('button', { name: 'Refresh dashboard' })).not.toBeDisabled()
  })

  it('moves dashboard actions into the shared header and omits the description chrome', async () => {
    mocks.dashboardStatus = 'running'
    mocks.dashboardDescription = 'Day-by-day calorie and macro tracking'
    renderDashboard()

    expect(screen.getByTestId('dashboard-header-actions')).toBeInTheDocument()
    expect(screen.queryByText(mocks.dashboardDescription)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Open dashboard in new window' }))
    expect(mocks.openDashboardExternal).toHaveBeenCalledWith('agent', 'dashboard', 'Dashboard')
  })
})

describe('DashboardView optimistic mount and retry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.agentSlug = 'agent'
    mocks.agentStatus = 'running'
    mocks.dashboardStatus = 'starting'
    mocks.dashboardDescription = ''
    mocks.dashboardStartupPhase = 'starting-server'
    mocks.dashboardFirstRun = undefined
    mocks.apiFetch.mockResolvedValue({ status: 200 })
  })

  it('mounts the iframe behind the status overlay while the server is starting', () => {
    renderDashboard()

    expect(document.querySelector('iframe')).not.toBeNull()
    expect(screen.getByText('Waiting for dashboard…')).toBeInTheDocument()
  })

  it('does not mount the iframe during dependency installation', () => {
    mocks.dashboardStartupPhase = 'installing-dependencies'

    renderDashboard()

    expect(document.querySelector('iframe')).toBeNull()
  })

  it('drops the overlay once the dashboard reports running', () => {
    const view = renderDashboard()
    expect(screen.getByText('Waiting for dashboard…')).toBeInTheDocument()

    mocks.dashboardStatus = 'running'
    view.rerender(<DashboardHarness />)

    expect(screen.queryByText('Waiting for dashboard…')).toBeNull()
    expect(document.querySelector('iframe')).not.toBeNull()
  })

  it('refetches a document that finished loading before the dashboard was running', () => {
    const view = renderDashboard()
    const early = document.querySelector('iframe')!
    fireEvent.load(early)

    mocks.dashboardStatus = 'running'
    view.rerender(<DashboardHarness />)

    const current = document.querySelector('iframe')!
    expect(current).not.toBe(early)
  })

  it('keeps a document loaded after running was already reported (no spurious reload)', () => {
    mocks.dashboardStatus = 'running'
    const view = renderDashboard()
    const frame = document.querySelector('iframe')!
    fireEvent.load(frame)

    view.rerender(<DashboardHarness />)

    expect(document.querySelector('iframe')).toBe(frame)
  })

  it('accepts a document once the probe confirms the dashboard answered', async () => {
    mocks.dashboardStatus = 'running'
    renderDashboard()
    const frame = document.querySelector('iframe')!

    fireEvent.load(frame)
    await act(async () => {})

    // Browsers fire 'load' even for failed navigations, so acceptance goes
    // through a HEAD probe of the same URL.
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      '/api/agents/agent/artifacts/dashboard/',
      { method: 'HEAD', cache: 'no-store' },
    )
    expect(document.querySelector('iframe')).toBe(frame)
  })

  it('does not probe a document that loaded before the dashboard was running', async () => {
    renderDashboard()
    const frame = document.querySelector('iframe')!

    fireEvent.load(frame)
    await act(async () => {})

    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it('retries with backoff when the loaded document fails the probe, bounded', async () => {
    vi.useFakeTimers()
    try {
      mocks.dashboardStatus = 'running'
      mocks.apiFetch.mockRejectedValue(new Error('fetch failed'))
      renderDashboard()
      let frame = document.querySelector('iframe')!

      // 3 retries with growing delays
      for (const delay of [1_000, 2_000, 4_000]) {
        fireEvent.load(frame)
        await act(async () => {}) // probe rejects → retry scheduled
        expect(document.querySelector('iframe')).toBe(frame)
        act(() => {
          vi.advanceTimersByTime(delay)
        })
        const next = document.querySelector('iframe')!
        expect(next).not.toBe(frame)
        frame = next
      }

      // Budget exhausted: the 4th failed probe is terminal
      fireEvent.load(frame)
      await act(async () => {})
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      expect(document.querySelector('iframe')).toBe(frame)
      expect(mocks.track).toHaveBeenLastCalledWith('dashboard_failed', expect.objectContaining({ reason_code: 'load_failed' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([404, 405])('accepts a document whose server answers the probe itself with %i', async (status) => {
    mocks.dashboardStatus = 'running'
    mocks.apiFetch.mockResolvedValue({ status })
    renderDashboard()
    const frame = document.querySelector('iframe')!

    fireEvent.load(frame)
    await act(async () => {})

    expect(document.querySelector('iframe')).toBe(frame)
    expect(screen.getByRole('button', { name: 'Refresh dashboard' })).not.toBeDisabled()
    expect(screen.queryByText('Waiting for dashboard…')).toBeNull()
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ attempt: 'open' }))
  })

  it('covers a document that is not served, then offers a retry that a person starts', async () => {
    vi.useFakeTimers()
    try {
      mocks.dashboardStatus = 'running'
      mocks.apiFetch.mockResolvedValue({ status: 502 })
      renderDashboard()

      // The first failed probe covers the document while the view loads it again.
      fireEvent.load(document.querySelector('iframe')!)
      await act(async () => {})
      expect(screen.getByText('Waiting for dashboard…')).toBeInTheDocument()

      for (const delay of [1_000, 2_000, 4_000]) {
        act(() => {
          vi.advanceTimersByTime(delay)
        })
        fireEvent.load(document.querySelector('iframe')!)
        await act(async () => {})
      }
      expect(screen.getByText('Dashboard failed to load.')).toBeInTheDocument()

      mocks.apiFetch.mockResolvedValue({ status: 200 })
      const failed = document.querySelector('iframe')!
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      const fresh = document.querySelector('iframe')!
      expect(fresh).not.toBe(failed)
      expect(screen.getByText('Waiting for dashboard…')).toBeInTheDocument()

      fireEvent.load(fresh)
      await act(async () => {})
      expect(screen.queryByText('Waiting for dashboard…')).toBeNull()
      expect(screen.queryByText('Dashboard failed to load.')).toBeNull()
      expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ attempt: 'refresh' }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('DashboardView comments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.agentSlug = 'agent'
    mocks.agentStatus = 'running'
    mocks.refetchedAgentStatus = 'running'
    mocks.dashboardStatus = 'running'
    mocks.dashboardStartupPhase = undefined
    mocks.canUse = true
    mocks.apiFetch.mockResolvedValue({ status: 200 })
    mocks.inspect.mockResolvedValue(null)
    mocks.createSession.mutateAsync.mockResolvedValue({ id: 'session-1' })
    mocks.pointing = { drawsAtAnchors: false }
    mocks.cursors = { sharesPointer: false, drawsAtAnchors: false }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers comment mode only to people who can start sessions on the agent', () => {
    mocks.canUse = false
    renderDashboard()
    expect(screen.getByRole('button', { name: 'Open dashboard in new window' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add comment' })).toBeNull()
  })

  it('lays the grid over the dashboard and sends the comment to a background session', async () => {
    const user = userEvent.setup()
    renderDashboard()

    await user.click(screen.getByRole('button', { name: 'Add comment' }))
    const overlay = await screen.findByTestId('dashboard-comment-overlay')
    expect(screen.getByRole('button', { name: 'Exit comment mode' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(overlay).getByText('Whole dashboard · click to pin a spot')).toBeVisible()

    fireEvent.click(overlay, { clientX: 10, clientY: 10 })
    expect(within(overlay).getByText('Pinned to this spot · drag or click to move')).toBeVisible()

    await user.type(within(overlay).getByPlaceholderText('What should change?'), 'Make the bars blue')
    await user.click(within(overlay).getByRole('button', { name: 'Send' }))

    expect(mocks.createSession.mutateAsync).toHaveBeenCalledOnce()
    const { agentSlug, message } = mocks.createSession.mutateAsync.mock.calls[0][0] as { agentSlug: string; message: string }
    expect(agentSlug).toBe('agent')
    expect(message).toMatch(/^Make the bars blue\n\n\[Dashboard comment context:\]\n/)
    expect(message).toContain('files in /workspace/artifacts/dashboard/')
    expect(message).toContain('- Pinned at')
    // A browser cannot capture the frame, so the agent is told to look itself.
    expect(message).toContain('No screenshot (this window cannot capture the page)')
    // Once as the overlay opened, once with the pin as it was sent.
    expect(mocks.inspect).toHaveBeenCalledTimes(2)
    expect(mocks.inspect.mock.calls[1][1]).toEqual({ x: expect.any(Number), y: expect.any(Number) })

    expect(mocks.toastSuccess).toHaveBeenCalledWith('Sent to agent', expect.objectContaining({ action: expect.objectContaining({ label: 'View' }) }))
    const { action } = mocks.toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    action.onClick()
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/agents/$slug/sessions/$sessionId', params: { slug: 'agent', sessionId: 'session-1' } })
    await waitFor(() => expect(screen.queryByTestId('dashboard-comment-overlay')).toBeNull())
    // The page named no element, so there is no place to show the agent at.
    expect(mocks.recordAnchor).not.toHaveBeenCalled()
  })

  it('records where a pinned comment points, for the session it started, and tells the agent how to mark its change', async () => {
    const user = userEvent.setup()
    mocks.inspect.mockResolvedValue({
      url: 'http://localhost/api/agents/agent/artifacts/dashboard/q3', basePath: '/api/agents/agent/artifacts/dashboard/', title: 'Q3',
      viewport: { width: 800, height: 600 }, scroll: { x: 0, y: 0, width: 800, height: 600 }, devicePixelRatio: 1, selection: '',
      element: { tag: 'div#chart', path: 'main > div#chart', text: 'Weekly bookings', rect: { x: 0, y: 0, width: 0, height: 0 }, selector: '#chart' },
      logs: [], droppedLogs: 0,
    })
    renderDashboard()

    await user.click(screen.getByRole('button', { name: 'Add comment' }))
    const overlay = await screen.findByTestId('dashboard-comment-overlay')
    fireEvent.click(overlay, { clientX: 10, clientY: 10 })
    await user.type(within(overlay).getByPlaceholderText('What should change?'), 'Split by region{Enter}')

    await waitFor(() => expect(mocks.recordAnchor).toHaveBeenCalledOnce())
    expect(mocks.recordAnchor).toHaveBeenCalledWith('agent', 'dashboard', {
      sessionId: 'session-1',
      anchor: { selector: '#chart', fx: 0.5, fy: 0.5, route: '/q3', tag: 'div#chart', text: 'Weekly bookings' },
    })
    const { message } = mocks.createSession.mutateAsync.mock.calls[0][0] as { message: string }
    expect(message).toContain('CSS selector `#chart`')
    expect(message).toContain('mark_dashboard_change tool, call it with dashboard "dashboard"')
  })

  it('offers someone who cannot instruct the agent a request instead of a comment', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    mocks.canUse = false
    mocks.pointing = { drawsAtAnchors: false, request: { onToggle, state: 'idle', disabled: false } }
    renderDashboard()

    expect(screen.queryByRole('button', { name: 'Add comment' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Request a change' }))
    expect(onToggle).toHaveBeenCalledOnce()
    expect(mocks.pointingOptions).toMatchObject({ agentSlug: 'agent', dashboardSlug: 'dashboard', canInstruct: false, active: true })
  })

  it('offers the switch that hides the agent only once the agent is on the dashboard', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    const { unmount } = renderDashboard()
    expect(screen.queryByRole('button', { name: 'What to show on this dashboard' })).toBeNull()
    unmount()

    mocks.pointing = { drawsAtAnchors: true, agentOnDashboard: { hidden: false, onToggle } }
    renderDashboard()
    await user.click(screen.getByRole('button', { name: 'What to show on this dashboard' }))
    await user.click(await screen.findByRole('switch', { name: 'Show the agent on the dashboard' }))
    expect(onToggle).toHaveBeenCalledOnce()
    expect(mocks.pointingOptions).toMatchObject({ canInstruct: true })
  })

  it('offers the switch that hides teammates\' cursors while cursors are shared, with or without the agent\'s', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    mocks.cursors = { sharesPointer: true, drawsAtAnchors: false, teammateCursors: { hidden: false, onToggle } }
    const { unmount } = renderDashboard()
    const menu = screen.getByRole('button', { name: 'What to show on this dashboard' })
    await user.click(menu)
    // Nothing of the agent is on this dashboard: its switch is not offered.
    expect(screen.queryByRole('switch', { name: 'Show the agent on the dashboard' })).toBeNull()
    const cursorsSwitch = await screen.findByTestId('dashboard-show-cursors-switch')
    expect(cursorsSwitch).toHaveAccessibleName('Show teammates’ cursors on the dashboard')
    expect(cursorsSwitch).toBeChecked()
    await user.click(cursorsSwitch)
    expect(onToggle).toHaveBeenCalledOnce()
    unmount()

    mocks.pointing = { drawsAtAnchors: true, agentOnDashboard: { hidden: true, onToggle: vi.fn() } }
    renderDashboard()
    await user.click(screen.getByRole('button', { name: 'What to show on this dashboard' }))
    expect(await screen.findByRole('switch', { name: 'Show the agent on the dashboard' })).not.toBeChecked()
    expect(screen.getByTestId('dashboard-show-cursors-switch')).toBeChecked()
  })

  it('crosses out the eye only when everything it offers is hidden', () => {
    const crossedOut = () => screen.getByTestId('dashboard-show-menu').classList.contains('text-muted-foreground')
    const offered = (agentHidden: boolean | null, cursorsHidden: boolean | null) => {
      mocks.pointing = { drawsAtAnchors: false, ...(agentHidden === null ? {} : { agentOnDashboard: { hidden: agentHidden, onToggle: vi.fn() } }) }
      mocks.cursors = { sharesPointer: true, drawsAtAnchors: false, ...(cursorsHidden === null ? {} : { teammateCursors: { hidden: cursorsHidden, onToggle: vi.fn() } }) }
      const view = renderDashboard()
      const result = crossedOut()
      view.unmount()
      return result
    }
    expect(offered(false, false)).toBe(false)
    expect(offered(true, false)).toBe(false)
    expect(offered(false, true)).toBe(false)
    expect(offered(true, true)).toBe(true)
    // Alone, each decides for itself.
    expect(offered(null, true)).toBe(true)
    expect(offered(null, false)).toBe(false)
    expect(offered(true, null)).toBe(true)
  })

  it('tells the page it shares cursors, and to watch its layout for a teammate\'s arrow as for the agent', async () => {
    const features = (frame: HTMLIFrameElement) => {
      const posted = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
      fireEvent.load(frame)
      return posted.mock.calls.map(([message]) => message as Record<string, unknown>).filter(message => message.type === 'gamut:dashboard-host-features').at(-1)
    }
    const alone = renderDashboard()
    expect(features(document.querySelector('iframe')!)).toEqual({ type: 'gamut:dashboard-host-features', comments: true, anchors: false, pointer: false })
    await act(async () => {})
    alone.unmount()

    mocks.cursors = { sharesPointer: true, drawsAtAnchors: true }
    renderDashboard()
    expect(features(document.querySelector('iframe')!)).toEqual({ type: 'gamut:dashboard-host-features', comments: true, anchors: true, pointer: true })
    await act(async () => {})
    // The cursors are for the same dashboard, of the same agent, on the same frame as everything else drawn on it.
    expect(mocks.cursorsOptions).toMatchObject({ agentSlug: 'agent', dashboardSlug: 'dashboard', active: true, frameLoads: 1 })
    expect(mocks.cursorsOptions?.frameRef).toBe(mocks.pointingOptions?.frameRef)
  })

  it('keeps the comment and says why when the session does not start', async () => {
    const user = userEvent.setup()
    mocks.createSession.mutateAsync.mockRejectedValue(new Error('Agent is offline'))
    renderDashboard()

    await user.click(screen.getByRole('button', { name: 'Add comment' }))
    const overlay = await screen.findByTestId('dashboard-comment-overlay')
    const field = within(overlay).getByPlaceholderText('What should change?')
    await user.type(field, 'Bigger title{Enter}')

    expect(await within(overlay).findByRole('alert')).toHaveTextContent('Agent is offline')
    expect(field).toHaveValue('Bigger title')
    expect(within(overlay).getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('keeps an open comment and its text through a reload of the dashboard', async () => {
    const user = userEvent.setup()
    renderDashboard()
    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})

    await user.click(screen.getByRole('button', { name: 'Add comment' }))
    const overlay = await screen.findByTestId('dashboard-comment-overlay')
    await user.type(within(overlay).getByPlaceholderText('What should change?'), 'Half typed')
    const frame = document.querySelector('iframe')

    await user.click(screen.getByRole('button', { name: 'Refresh dashboard' }))
    expect(document.querySelector('iframe')).not.toBe(frame)
    expect(screen.getByTestId('dashboard-comment-overlay')).toBeInTheDocument()
    expect(within(screen.getByTestId('dashboard-comment-overlay')).getByPlaceholderText('What should change?')).toHaveValue('Half typed')
  })

  it('leaves a right-click in the comment field to the field (spellcheck, paste), and pins on the grid', async () => {
    const user = userEvent.setup()
    renderDashboard()
    await user.click(screen.getByRole('button', { name: 'Add comment' }))
    const overlay = await screen.findByTestId('dashboard-comment-overlay')

    // fireEvent returns false when the event was default-prevented.
    expect(fireEvent.contextMenu(within(overlay).getByPlaceholderText('What should change?'))).toBe(true)
    expect(within(overlay).getByText('Whole dashboard · click to pin a spot')).toBeVisible()
    expect(fireEvent.contextMenu(overlay, { clientX: 5, clientY: 5 })).toBe(false)
    expect(within(overlay).getByText('Pinned to this spot · drag or click to move')).toBeVisible()
  })

  it('leaves comment mode on Escape', async () => {
    const user = userEvent.setup()
    renderDashboard()
    await user.click(screen.getByRole('button', { name: 'Add comment' }))
    await screen.findByTestId('dashboard-comment-overlay')

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('dashboard-comment-overlay')).toBeNull())
    expect(screen.getByRole('button', { name: 'Add comment' })).toHaveAttribute('aria-pressed', 'false')
    expect(mocks.createSession.mutateAsync).not.toHaveBeenCalled()
  })

  it('opens its menu on a right-click in the dashboard and pins the comment there', async () => {
    const user = userEvent.setup()
    renderDashboard()
    const frame = document.querySelector('iframe')!
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200))

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { type: DASHBOARD_CONTEXT_MENU_TYPE, x: 30, y: 40 },
      }))
    })
    await user.click(await screen.findByRole('menuitem', { name: 'Comment here…' }))

    const overlay = await screen.findByTestId('dashboard-comment-overlay')
    expect(within(overlay).getByText('Pinned to this spot · drag or click to move')).toBeVisible()
    await user.type(within(overlay).getByPlaceholderText('What should change?'), 'This one{Enter}')
    await waitFor(() => expect(mocks.createSession.mutateAsync).toHaveBeenCalledOnce())
    expect(mocks.inspect.mock.calls[1][1]).toEqual({ x: 30, y: 40 })
    const { message } = mocks.createSession.mutateAsync.mock.calls[0][0] as { message: string }
    expect(message).toContain('- Pinned at (30, 40) px in the viewport, 10% across and 20% down')
  })

  it('a Refresh while the page check is still out does not let that old check settle the new attempt', async () => {
    const user = userEvent.setup()
    let answerOld!: (res: { status: number }) => void
    mocks.apiFetch.mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve }))
    renderDashboard()
    const frame = document.querySelector('iframe')!
    fireEvent.load(frame)
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: DASHBOARD_CONTEXT_MENU_TYPE, x: 30, y: 40 } }))
    })
    await user.click(await screen.findByRole('menuitem', { name: 'Refresh dashboard' }))
    await act(async () => answerOld({ status: 200 }))
    expect(mocks.track.mock.calls.filter(([event]) => event === 'dashboard_ready')).toEqual([])

    fireEvent.load(document.querySelector('iframe')!)
    await act(async () => {})
    expect(mocks.track).toHaveBeenLastCalledWith('dashboard_ready', expect.objectContaining({ attempt: 'refresh' }))
  })

  it('ignores a right-click posted by any window but its own frame', async () => {
    renderDashboard()
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: window,
        data: { type: DASHBOARD_CONTEXT_MENU_TYPE, x: 30, y: 40 },
      }))
    })
    await act(async () => {})
    expect(screen.queryByRole('menuitem', { name: 'Comment here…' })).toBeNull()
  })
})
