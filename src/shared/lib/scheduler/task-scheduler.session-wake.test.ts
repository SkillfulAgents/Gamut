import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SessionWait } from '@shared/lib/session-waits'
import type { Task } from '@shared/lib/background-work'

vi.mock('@shared/lib/agent-actor/agent-catalog', async () =>
  (await import('@shared/lib/agent-actor/testing/agent-fixture')).catalogFixture('agent-one'))

const mockGetDueTasks = vi.fn()
const mockCloseWake = vi.fn()
vi.mock('@shared/lib/session-waits', async (original) => ({
  ...await original<typeof import('@shared/lib/session-waits')>(),
  sessionWaits: { get: async (id: string) => (id === wake.id ? wake : null), waitingOn: async () => [], heldBy: async () => [] },
}))
const mockMarkTaskExecuted = vi.fn()
const mockMarkTaskFailed = vi.fn()
const mockUpdateNextExecution = vi.fn()

vi.mock('@shared/lib/services/scheduled-task-service', () => ({
  getDueTasks: (...args: unknown[]) => mockGetDueTasks(...args),
  closeWake: (...args: unknown[]) => mockCloseWake(...args),
  getTaskOrWake: async (id: string) => (id === wake.id ? { id, status: 'pending', nextExecutionAt: new Date(wake.wakeAt), wake } : null),
  listPendingScheduledTaskIds: async () => [],
  markTaskExecuted: (...args: unknown[]) => mockMarkTaskExecuted(...args),
  markTaskFailed: (...args: unknown[]) => mockMarkTaskFailed(...args),
  updateNextExecution: (...args: unknown[]) => mockUpdateNextExecution(...args),
}))

const mockCreateSession = vi.fn()
const mockSendMessage = vi.fn()
const mockEnsureRunning = vi.fn()

// The actor reaches the container client through getClient after start();
// hand back whatever ensureRunning last resolved to.
let mockClient: unknown
vi.mock('@shared/lib/container/container-host', async () => {
  const { hostFromManagerMock } = await import('@shared/lib/agent-actor/testing/host-from-manager-mock')
  return {
    containerHost: hostFromManagerMock({
      ensureRunning: async (...args: unknown[]) => {
        mockClient = await mockEnsureRunning(...args)
        return mockClient
      },
      getClient: () => mockClient,
    }),
  }
})

vi.mock('@shared/lib/config/settings', () => ({
  getEffectiveModels: () => ({
    agentModel: 'claude-sonnet-4-20250514',
    browserModel: 'claude-sonnet-4-20250514',
    dashboardBuilderModel: 'claude-sonnet-4-20250514',
  }),
}))

vi.mock('@shared/lib/services/agent-preferences-service', () => ({
  readAgentPreferences: () => Promise.resolve({}),
}))

const mockSubscribeToSession = vi.fn()
const mockMarkSessionActive = vi.fn()
const mockMarkSessionIdle = vi.fn()
const mockIsSubscribed = vi.fn()
const mockCancelAwaitingInput = vi.fn()
const mockPublishGlobal = vi.fn()
const mockEmit = vi.fn()

vi.mock('@shared/lib/notifications/global-feed', () => ({
  globalFeed: { publish: (...args: unknown[]) => mockPublishGlobal(...args), subscribe: () => () => {} },
}))

vi.mock('@shared/lib/agent-actor/live/live-sessions', async () => ({
  LiveSessions: (await import('@shared/lib/agent-actor/testing/live-sessions-double')).liveSessionsDouble({
    markSending: (agentSlug, sessionId) => {
      mockMarkSessionActive(agentSlug, sessionId)
      return { queued: false, rollback: () => mockMarkSessionIdle(agentSlug, sessionId) }
    },
    subscribe: (...args) => mockSubscribeToSession(...args),
    markActive: (...args) => mockMarkSessionActive(...args),
    markIdle: (...args) => mockMarkSessionIdle(...args),
    isSubscribed: (...args) => mockIsSubscribed(...args),
    cancelAwaitingInput: (...args) => mockCancelAwaitingInput(...args),
    emit: (...args) => mockEmit(...args),
  }),
}))

const mockTriggerScheduledSessionResumed = vi.fn()

vi.mock('@shared/lib/notifications/notification-manager', () => ({
  notificationManager: {
    signalAutomationRun: (...args: unknown[]) =>
      mockTriggerScheduledSessionResumed(...args),
  },
}))

const mockGetSessionForScheduledExecution = vi.fn()
const mockRegisterSession = vi.fn()
const mockUpdateSessionMetadata = vi.fn()
const mockGetSessionMetadata = vi.fn()

vi.mock('@shared/lib/services/session-service', () => ({
  getSessionForScheduledExecution: (...args: unknown[]) =>
    mockGetSessionForScheduledExecution(...args),
  registerSession: (...args: unknown[]) => mockRegisterSession(...args),
  updateSessionMetadata: (...args: unknown[]) => mockUpdateSessionMetadata(...args),
  getSessionMetadata: (...args: unknown[]) => mockGetSessionMetadata(...args),
}))

const mockGetSecretEnvVars = vi.fn()

vi.mock('@shared/lib/services/secrets-service', () => ({
  getSecretEnvVars: (...args: unknown[]) => mockGetSecretEnvVars(...args),
}))

const mockAgentExists = vi.fn()

vi.mock('@shared/lib/services/agent-service', () => ({
  agentExists: (...args: unknown[]) => mockAgentExists(...args),
}))

const mockGetNextCronTime = vi.fn()

vi.mock('@shared/lib/services/schedule-parser', () => ({
  getNextCronTime: (...args: unknown[]) => mockGetNextCronTime(...args),
}))

vi.mock('@shared/lib/platform-attribution', () => ({
  runWithOptionalUser: (_userId: string | null | undefined, fn: () => unknown) => fn(),
}))

vi.mock('@shared/lib/error-reporting', () => ({
  captureException: vi.fn(),
}))

import { taskScheduler } from './task-scheduler'

const wakeExecutionAt = new Date('2026-06-26T17:00:00.000Z')

const wake: SessionWait<'wake'> = {
  id: 'wake-task-1', createdAt: new Date('2026-06-25T16:00:00.000Z'),
  waiter: { type: 'session', agentSlug: 'agent-one', sessionId: 'sleeping-session-1' },
  on: { kind: 'wake' }, scheduleExpression: 'at tomorrow 9am', wakeAt: wakeExecutionAt.getTime(),
  note: 'Check whether Dana replied to the intro email', createdByUserId: 'user-1', timezone: 'America/Los_Angeles',
}

async function fireWake() {
  await taskScheduler.start()
  const task: Task = taskScheduler.tasks.find(task => task.type === 'agent.cron')!
  return task.execute({ scheduleId: wake.id, scheduledFor: wake.wakeAt }, {
    jobId: 'cron:wake-task-1', executionId: 'run', attempt: 1, signal: new AbortController().signal, now: Date.now,
  })
}

describe('TaskScheduler session wake (resume) branch', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    taskScheduler.stop()
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.clearAllMocks()
    vi.useFakeTimers()
    // 5 minutes after the wake was due — well within the retry window
    vi.setSystemTime(new Date('2026-06-26T17:05:00.000Z'))

    mockGetDueTasks.mockResolvedValue([])
    mockEnsureRunning.mockResolvedValue({
      createSession: mockCreateSession,
      sendMessage: mockSendMessage,
    })
    mockCreateSession.mockResolvedValue({ id: 'new-session-should-not-happen' })
    mockSendMessage.mockResolvedValue({})
    mockSubscribeToSession.mockResolvedValue(undefined)
    mockIsSubscribed.mockReturnValue(false)
    mockCancelAwaitingInput.mockResolvedValue(undefined)
    mockTriggerScheduledSessionResumed.mockResolvedValue(undefined)
    mockRegisterSession.mockResolvedValue(undefined)
    mockUpdateSessionMetadata.mockResolvedValue(undefined)
    mockGetSessionMetadata.mockResolvedValue({
      name: 'Email follow-up',
      createdAt: '2026-06-20T10:00:00.000Z',
    })
    mockGetSecretEnvVars.mockResolvedValue([])
    mockAgentExists.mockResolvedValue(true)
    mockGetSessionForScheduledExecution.mockResolvedValue(null)
    mockMarkTaskExecuted.mockResolvedValue(undefined)
    mockMarkTaskFailed.mockResolvedValue(undefined)
  })

  afterEach(() => {
    taskScheduler.stop()
    vi.useRealTimers()
    consoleErrorSpy.mockRestore()
  })

  it('resumes the existing session instead of creating a new one', async () => {
    await fireWake()

    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockRegisterSession).not.toHaveBeenCalled()
    expect(mockEnsureRunning).toHaveBeenCalledWith('agent-one')

    expect(mockSendMessage).toHaveBeenCalledTimes(1)
    const [sessionId, content, uuid, options] = mockSendMessage.mock.calls[0]
    expect(sessionId).toBe('sleeping-session-1')
    expect(content.startsWith('[SYSTEM] ')).toBe(true)
    expect(content).toContain('resuming as scheduled')
    expect(content).toContain('Check whether Dana replied to the intro email')
    expect(typeof uuid).toBe('string')
    expect(options).toMatchObject({ shouldQuery: true })
    expect(options).not.toHaveProperty('preserveRuntime')

    expect(mockMarkSessionActive).toHaveBeenCalledWith('agent-one', 'sleeping-session-1')
    expect(mockCloseWake).toHaveBeenCalledWith(wake)
  })

  it('subscribes the session for SSE when not already subscribed', async () => {
    mockIsSubscribed.mockReturnValue(false)

    await fireWake()

    // The delivery's own metadata read is handed on, so the attach reads nothing.
    expect(mockSubscribeToSession).toHaveBeenCalledWith(
      'agent-one', 'sleeping-session-1', expect.anything(), 'sleeping-session-1', expect.objectContaining({ name: 'Email follow-up' }),
    )
  })

  it('does not re-subscribe an already-subscribed session', async () => {
    mockIsSubscribed.mockReturnValue(true)

    await fireWake()

    expect(mockSubscribeToSession).not.toHaveBeenCalled()
    expect(mockSendMessage).toHaveBeenCalledTimes(1)
  })

  it('cancels a stale awaiting-input state before sending the wake message', async () => {
    await fireWake()

    expect(mockCancelAwaitingInput).toHaveBeenCalledWith('agent-one', 'sleeping-session-1')
    expect(mockCancelAwaitingInput.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendMessage.mock.invocationCallOrder[0]
    )
  })

  it('records the wake in session metadata after sending (duplicate-fire guard state)', async () => {
    await fireWake()

    expect(mockUpdateSessionMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'agent-one' }),
      'sleeping-session-1',
      {
        lastWake: {
          taskId: 'wake-task-1',
          executionAt: wakeExecutionAt.toISOString(),
        },
      }
    )
    // Side effect first, record after — mirrors the create path's crash-window semantics
    expect(mockSendMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdateSessionMetadata.mock.invocationCallOrder[0]
    )
  })

  it('still fires when the last recorded wake was for a previous sleep cycle', async () => {
    mockGetSessionMetadata.mockResolvedValue({
      name: 'Email follow-up',
      lastWake: {
        taskId: 'an-earlier-wake-task',
        executionAt: '2026-06-25T17:00:00.000Z',
      },
    })

    await fireWake()

    expect(mockSendMessage).toHaveBeenCalledTimes(1)
    expect(mockCloseWake).toHaveBeenCalledWith(wake)
  })

  it('still fails a regular one-shot task immediately on error', async () => {
    mockGetDueTasks.mockResolvedValue([{
      id: 'regular-task-1', agentSlug: 'agent-one', nextExecutionAt: wakeExecutionAt, isRecurring: false, resumeSessionId: null,
    }])
    mockCreateSession.mockRejectedValue(new Error('boom'))

    await taskScheduler.triggerExecution()

    expect(mockMarkTaskFailed).toHaveBeenCalledWith('regular-task-1', expect.any(String))
  })

  it('fails a legacy session wake task instead of starting a session from its note', async () => {
    mockGetDueTasks.mockResolvedValue([{
      id: 'legacy-wake', agentSlug: 'agent-one', nextExecutionAt: wakeExecutionAt, isRecurring: false, resumeSessionId: 'sleeping-session-1',
    }])

    await taskScheduler.triggerExecution()

    expect(mockMarkTaskFailed).toHaveBeenCalledWith('legacy-wake', 'Session wakes must run from session waits')
    expect(mockCreateSession).not.toHaveBeenCalled()
  })

  it('signals the resumed session once, and starts no other', async () => {
    await fireWake()

    expect(mockTriggerScheduledSessionResumed).toHaveBeenCalledTimes(1)
    expect(mockTriggerScheduledSessionResumed).toHaveBeenCalledWith('session_scheduled', 'sleeping-session-1', 'agent-one')
  })
})
