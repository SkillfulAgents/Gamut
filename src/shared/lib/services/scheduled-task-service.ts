import { getSettings } from '@shared/lib/config/settings'
import { storedRuntimeOptionsUpdate, type StoredRuntimeOptions } from '@shared/lib/container/runtime-options'
/**
 * Scheduled Task Service
 *
 * Database operations for scheduled tasks.
 * Handles creating, listing, updating, and cancelling scheduled tasks.
 */

import { db } from '@shared/lib/db'
import { sessionWaits, ofKind, type SessionRef, type SessionWait, type SessionWaiter } from '@shared/lib/session-waits'
import { globalFeed } from '@shared/lib/notifications/global-feed'
import { changesOf } from '@shared/lib/db/batch'
import { scheduledTasks, type ScheduledTask, type NewScheduledTask } from '@shared/lib/db/schema'
import { eq, and, lte, inArray, isNotNull, isNull, desc, sql } from 'drizzle-orm'
import { getNextCronTime, parseAtSyntax } from './schedule-parser'
import { trackServerEvent } from '../analytics/server-analytics'
import { serializeByKey } from '@shared/lib/utils/keyed-queue'
import { background } from '@shared/lib/background'
import { isBackgroundWorkInitialized, taskManager } from '@shared/lib/background-work'
import { AGENT_CRON_TASK_TYPE, agentCronJobId, type AgentCronPayload } from '../scheduler/agent-cron-schema'

// Re-export the ScheduledTask type for external use
export type { ScheduledTask, NewScheduledTask }

// ============================================================================
// Types
// ============================================================================

export interface CreateScheduledTaskParams extends Partial<StoredRuntimeOptions> {
  agentSlug: string
  scheduleType: 'at' | 'cron'
  scheduleExpression: string
  prompt: string
  name?: string
  createdBySessionId?: string
  createdByUserId?: string
  timezone?: string
}

export interface OpenWakeParams {
  agentSlug: string
  // 'at' syntax expression, e.g. "at tomorrow 9am"
  scheduleExpression: string
  // Why the session is sleeping / what to check on wake — echoed back verbatim
  // in the wake message.
  note: string
  // One line for the user, shown in the pending-wake banner.
  summary?: string
  sessionId: string
  createdByUserId?: string
  timezone?: string
}

export interface UpdateNextExecutionParams {
  taskId: string
  nextTime: Date
  sessionId: string
}

export interface ScheduledTaskPatch {
  scheduleExpression?: string
  prompt?: string
}

// ============================================================================
// Local Wakeups
// ============================================================================

const SYNC_RETRY_MS = 60_000

/**
 * Brings a schedule's local wakeup into line with its record: set for when the
 * record says while it is pending, gone otherwise. The record is read here, in
 * order per schedule, so writes landing close together end with the wakeup the
 * last of them asks for, whatever order their callers get here in. A process
 * that dispatches no scheduled work (a script, or a test without the task
 * registered) has no wakeups to keep.
 */
export async function syncScheduleWakeup(taskId: string): Promise<void> {
  if (!isBackgroundWorkInitialized() || !taskManager().handles(AGENT_CRON_TASK_TYPE)) return
  await serializeByKey(`schedule-wakeup:${taskId}`, async () => {
    const task = await getTaskOrWake(taskId)
    if (task?.status !== 'pending') {
      await taskManager().cancel(agentCronJobId(taskId))
      return
    }
    const scheduledFor = task.nextExecutionAt.getTime()
    const payload: AgentCronPayload = { scheduleId: taskId, scheduledFor }
    await taskManager().at(scheduledFor, agentCronJobId(taskId), { taskType: AGENT_CRON_TASK_TYPE, payload })
  })
}

/**
 * After a write that landed. A wakeup that could not be brought into line is
 * reported and does not fail the write. It looks at the record again in a minute,
 * so a pending schedule is not left without one.
 */
async function afterScheduleWrite(taskId: string): Promise<void> {
  try {
    await syncScheduleWakeup(taskId)
  } catch (error) {
    console.error(`[ScheduledTasks] Could not update the wakeup of schedule ${taskId}; looking again in a minute:`, error)
    const lookAgain: AgentCronPayload = { scheduleId: taskId, scheduledFor: Date.now() }
    background(taskManager().at(Date.now() + SYNC_RETRY_MS, agentCronJobId(taskId), { taskType: AGENT_CRON_TASK_TYPE, payload: lookAgain }), { name: 'scheduled-task-service.retry-wakeup' })
    // Loaded on a failure, not with this module: error reporting brings the
    // Sentry SDK, which most of this module's importers never otherwise load.
    const { captureException } = await import('@shared/lib/error-reporting')
    captureException(error, { tags: { component: 'task-scheduler', phase: 'sync-wakeup' }, extra: { taskId } })
  }
}

/**
 * Notify the list and the open session. A failed broadcast cannot undo the write.
 */
function announceWake({ agentSlug, sessionId }: SessionRef): void {
  globalFeed.publish({ type: 'session_updated', sessionId, agentSlug })
  background(async () => {
    const { agents } = await import('@shared/lib/agent-actor')
    await (await agents.get(agentSlug))?.sessions.broadcastUpdate(sessionId)
  }, { name: 'scheduled-task-service.announce-wake' })
}

/** Only the closer of this exact row cancels its timer and rechecks its callers. */
export async function closeWake(wake: SessionWait<'wake'>): Promise<boolean> {
  if (!(await sessionWaits.close(wake.id))) return false
  await afterScheduleWrite(wake.id)
  announceWake(wake.waiter)
  background(async () => {
    const { lookAtCallee } = await import('./x-agent/wait-notices')
    await lookAtCallee(wake.waiter)
  }, { name: 'scheduled-task-service.recheck-callee' })
  return true
}

// ============================================================================
// Create Operations
// ============================================================================

/**
 * Create a new scheduled task
 */
export async function createScheduledTask(
  params: CreateScheduledTaskParams
): Promise<string> {
  const id = crypto.randomUUID()

  // Calculate next execution time based on schedule type (timezone-aware)
  const tz = params.timezone || undefined
  let nextExecutionAt: Date
  if (params.scheduleType === 'at') {
    nextExecutionAt = parseAtSyntax(params.scheduleExpression, tz)
  } else {
    nextExecutionAt = getNextCronTime(params.scheduleExpression, tz)
  }

  const newTask: NewScheduledTask = {
    id,
    agentSlug: params.agentSlug,
    scheduleType: params.scheduleType,
    scheduleExpression: params.scheduleExpression,
    prompt: params.prompt,
    name: params.name,
    status: 'pending',
    nextExecutionAt,
    isRecurring: params.scheduleType === 'cron',
    executionCount: 0,
    createdAt: new Date(),
    createdBySessionId: params.createdBySessionId,
    createdByUserId: params.createdByUserId,
    timezone: params.timezone || null,
    llmProviderId: params.model ? (params.llmProviderId === undefined ? (await getSettings()).llmDefault?.llmProviderId : params.llmProviderId) : null,
    model: params.model || null,
    effort: params.effort || null,
    speed: params.speed || null,
  }

  await db.insert(scheduledTasks).values(newTask)
  await afterScheduleWrite(id)

  trackServerEvent('task_scheduled', {
    scheduleType: params.scheduleType,
    isRecurring: params.scheduleType === 'cron',
    scheduleExpression: params.scheduleExpression,
    agentSlug: params.agentSlug,
  })

  return id
}

/**
 * Read the displaced wake for the tool result, then swap ids in one write.
 * Serialize replacements so each one cancels the timer it displaced.
 */
export function openWake(params: OpenWakeParams) {
  return serializeByKey(`session-wake:${params.agentSlug}\u0000${params.sessionId}`, async () => {
    const { agentSlug, sessionId, ...fields } = params
    const wakeAt = parseAtSyntax(params.scheduleExpression, params.timezone).getTime()
    const waiter: SessionWaiter = { type: 'session', agentSlug, sessionId }
    const [replaced] = ofKind(await sessionWaits.heldBy(waiter), 'wake')
    const { id } = await sessionWaits.open({ waiter, on: { kind: 'wake' }, wakeAt, ...fields })
    if (replaced) await afterScheduleWrite(replaced.id)
    await afterScheduleWrite(id)
    announceWake(waiter)

    trackServerEvent('task_scheduled', {
      scheduleType: 'at', isRecurring: false, scheduleExpression: params.scheduleExpression, agentSlug,
    })
    return { taskId: id, replaced }
  })
}

export async function patchWake(wake: SessionWait<'wake'>, patch: ScheduledTaskPatch): Promise<boolean> {
  const { scheduleExpression, prompt: note } = patch
  const wakeAt = scheduleExpression === undefined ? undefined : parseAtSyntax(scheduleExpression, wake.timezone ?? undefined).getTime()
  if (!(await sessionWaits.patchWake(wake.id, { scheduleExpression, wakeAt, note }))) return false
  if (wakeAt !== undefined) await afterScheduleWrite(wake.id)
  announceWake(wake.waiter)
  return true
}

// ============================================================================
// Read Operations
// ============================================================================

/**
 * The fields shared by the schedule tools and the two routes that accept wake ids.
 */
export function wakeSchedule(wake: SessionWait<'wake'>) {
  const scheduleType: ScheduledTask['scheduleType'] = 'at'
  return {
    wake, id: wake.id, agentSlug: wake.waiter.agentSlug, resumeSessionId: wake.waiter.sessionId,
    scheduleType, scheduleExpression: wake.scheduleExpression, nextExecutionAt: new Date(wake.wakeAt),
    status: 'pending', name: wake.summary, prompt: wake.note, timezone: wake.timezone,
  }
}

export async function getTaskOrWake(id: string) {
  const wake = await sessionWaits.get(id, 'wake')
  return wake ? wakeSchedule(wake) : getScheduledTask(id)
}

/**
 * Get a single scheduled task by ID
 */
export async function getScheduledTask(taskId: string): Promise<ScheduledTask | null> {
  const results = await db
    .select()
    .from(scheduledTasks)
    .where(eq(scheduledTasks.id, taskId))

  return results[0] || null
}

/**
 * List all scheduled tasks for an agent
 */
export async function listScheduledTasks(agentSlug: string): Promise<ScheduledTask[]> {
  return db
    .select()
    .from(scheduledTasks)
    .where(eq(scheduledTasks.agentSlug, agentSlug))
}

/** The ids of every schedule waiting to fire, across agents: what startup sets wakeups for. */
export async function listPendingScheduledTaskIds(): Promise<string[]> {
  const rows = await db
    .select({ id: scheduledTasks.id })
    .from(scheduledTasks)
    .where(eq(scheduledTasks.status, 'pending'))
  return rows.map((row) => row.id)
}

/**
 * List pending and paused scheduled tasks for an agent (i.e. everything still
 * on the schedule, whether actively firing or temporarily paused).
 */
export async function listPendingScheduledTasks(agentSlug: string): Promise<ScheduledTask[]> {
  return db
    .select()
    .from(scheduledTasks)
    .where(
      and(
        eq(scheduledTasks.agentSlug, agentSlug),
        inArray(scheduledTasks.status, ['pending', 'paused'])
      )
    )
}

/**
 * Batch version: list pending and paused scheduled tasks for multiple agents in a single query.
 * Returns a Map from agentSlug to array of ScheduledTask.
 */
export async function listPendingScheduledTasksByAgents(agentSlugs: string[]): Promise<Map<string, ScheduledTask[]>> {
  if (agentSlugs.length === 0) return new Map()

  const rows = await db
    .select()
    .from(scheduledTasks)
    .where(and(
      inArray(scheduledTasks.agentSlug, agentSlugs),
      inArray(scheduledTasks.status, ['pending', 'paused'])
    ))

  const result = new Map<string, ScheduledTask[]>()
  for (const row of rows) {
    let list = result.get(row.agentSlug)
    if (!list) { list = []; result.set(row.agentSlug, list) }
    list.push(row)
  }
  return result
}

/**
 * List cancelled recurring scheduled tasks for an agent (excludes one-time tasks)
 */
export async function listCancelledScheduledTasks(agentSlug: string): Promise<ScheduledTask[]> {
  return db
    .select()
    .from(scheduledTasks)
    .where(
      and(
        eq(scheduledTasks.agentSlug, agentSlug),
        eq(scheduledTasks.status, 'cancelled'),
        eq(scheduledTasks.scheduleType, 'cron')
      )
    )
}

/**
 * List one-time scheduled tasks that have fired and created a standalone
 * session. Session wakes are excluded: they resume an existing interactive
 * session and are surfaced on that session instead of in automation history.
 */
export async function listCompletedOneTimeTasks(agentSlug: string): Promise<ScheduledTask[]> {
  return db
    .select()
    .from(scheduledTasks)
    .where(
      and(
        eq(scheduledTasks.agentSlug, agentSlug),
        eq(scheduledTasks.scheduleType, 'at'),
        eq(scheduledTasks.status, 'executed'),
        isNull(scheduledTasks.resumeSessionId),
        isNotNull(scheduledTasks.lastSessionId)
      )
    )
    .orderBy(desc(scheduledTasks.lastExecutedAt))
}

/**
 * Get all tasks that are due for execution
 * (nextExecutionAt <= now and status = 'pending')
 */
export async function getDueTasks(): Promise<ScheduledTask[]> {
  return db
    .select()
    .from(scheduledTasks)
    .where(
      and(
        eq(scheduledTasks.status, 'pending'),
        lte(scheduledTasks.nextExecutionAt, new Date())
      )
    )
}

// ============================================================================
// Update Operations
// ============================================================================

/**
 * Cancel a scheduled task
 */
export async function cancelScheduledTask(taskId: string): Promise<boolean> {
  const result = await db
    .update(scheduledTasks)
    .set({
      status: 'cancelled',
      cancelledAt: new Date(),
    })
    .where(
      and(
        eq(scheduledTasks.id, taskId),
        inArray(scheduledTasks.status, ['pending', 'paused'])
      )
    )

  const cancelled = changesOf(result) > 0
  if (cancelled) await afterScheduleWrite(taskId)
  return cancelled
}

/**
 * Pause a recurring scheduled task. Paused tasks are not executed by the
 * scheduler. Resuming recomputes `nextExecutionAt` from the cron expression.
 */
export async function pauseScheduledTask(taskId: string): Promise<boolean> {
  const result = await db
    .update(scheduledTasks)
    .set({
      status: 'paused',
      pausedAt: new Date(),
    })
    .where(
      and(
        eq(scheduledTasks.id, taskId),
        eq(scheduledTasks.status, 'pending'),
        eq(scheduledTasks.scheduleType, 'cron')
      )
    )

  const paused = changesOf(result) > 0
  if (paused) await afterScheduleWrite(taskId)
  return paused
}

/**
 * Resume a paused scheduled task. `nextExecutionAt` is recomputed from the
 * cron expression so missed executions are skipped.
 */
export async function resumeScheduledTask(taskId: string): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (!task || task.status !== 'paused' || task.scheduleType !== 'cron') return false

  const nextExecutionAt = getNextCronTime(task.scheduleExpression, task.timezone || undefined)

  const result = await db
    .update(scheduledTasks)
    .set({
      status: 'pending',
      nextExecutionAt,
      pausedAt: null,
      // Re-anchoring abandons any held fire, so the streak counting it goes too.
      consecutiveSkips: 0,
      lastSkippedAt: null,
    })
    .where(eq(scheduledTasks.id, taskId))

  const resumed = changesOf(result) > 0
  if (resumed) await afterScheduleWrite(taskId)
  return resumed
}

/**
 * Mark a one-time task as executed
 */
export async function markTaskExecuted(
  taskId: string,
  sessionId: string
): Promise<void> {
  await db
    .update(scheduledTasks)
    .set({
      status: 'executed',
      lastExecutedAt: new Date(),
      lastSessionId: sessionId,
      executionCount: 1,
    })
    .where(eq(scheduledTasks.id, taskId))
}

/**
 * Update next execution time for a recurring task
 */
export async function updateNextExecution(
  taskId: string,
  nextTime: Date,
  sessionId: string
): Promise<void> {
  const task = await getScheduledTask(taskId)
  if (!task) return

  await db
    .update(scheduledTasks)
    .set({
      nextExecutionAt: nextTime,
      lastExecutedAt: new Date(),
      lastSessionId: sessionId,
      executionCount: task.executionCount + 1,
      consecutiveSkips: 0,
      lastSkippedAt: null,
    })
    .where(eq(scheduledTasks.id, taskId))
}

/**
 * Record that a recurring task's fire was held this cycle because its previous
 * run is still busy (the scheduler's overlap guard). Leaves nextExecutionAt
 * alone so the task stays due and fires on the first look after the run
 * settles; updateNextExecution clears the streak on that fire.
 */
export async function recordTaskSkip(taskId: string): Promise<void> {
  await db
    .update(scheduledTasks)
    .set({
      consecutiveSkips: sql`${scheduledTasks.consecutiveSkips} + 1`,
      lastSkippedAt: new Date(),
    })
    .where(eq(scheduledTasks.id, taskId))
}

/**
 * Advance a recurring task past a failed fire attempt without recording an
 * execution. lastSessionId stays pointing at the previous run — blanking it
 * would disarm the overlap guard — and the hold streak survives, since a
 * failure is not a fire.
 */
export async function rescheduleAfterFailure(taskId: string, nextTime: Date): Promise<void> {
  await db
    .update(scheduledTasks)
    .set({ nextExecutionAt: nextTime })
    .where(eq(scheduledTasks.id, taskId))
}

/**
 * Mark a task as failed
 */
export async function markTaskFailed(taskId: string, _error: string): Promise<void> {
  await db
    .update(scheduledTasks)
    .set({
      status: 'failed',
      lastExecutedAt: new Date(),
    })
    .where(eq(scheduledTasks.id, taskId))
}

/**
 * Reset a failed or cancelled task back to pending
 */
export async function resetScheduledTask(taskId: string): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (!task) return false

  // Calculate next execution time (timezone-aware)
  const tz = task.timezone || undefined
  let nextExecutionAt: Date
  if (task.scheduleType === 'at') {
    // For 'at' tasks, use the original expression to recalculate
    nextExecutionAt = parseAtSyntax(task.scheduleExpression, tz)
  } else {
    nextExecutionAt = getNextCronTime(task.scheduleExpression, tz)
  }

  const result = await db
    .update(scheduledTasks)
    .set({
      status: 'pending',
      nextExecutionAt,
      consecutiveSkips: 0,
      lastSkippedAt: null,
    })
    .where(eq(scheduledTasks.id, taskId))

  const reset = changesOf(result) > 0
  if (reset) await afterScheduleWrite(taskId)
  return reset
}

/**
 * Update a task's timezone and recalculate next execution time.
 */
export async function updateTaskTimezone(taskId: string, timezone: string): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (!task || (task.status !== 'pending' && task.status !== 'paused')) return false

  const tz = timezone || undefined
  let nextExecutionAt: Date
  if (task.scheduleType === 'at') {
    nextExecutionAt = parseAtSyntax(task.scheduleExpression, tz)
  } else {
    nextExecutionAt = getNextCronTime(task.scheduleExpression, tz)
  }

  const result = await db
    .update(scheduledTasks)
    .set({ timezone, nextExecutionAt })
    .where(eq(scheduledTasks.id, taskId))

  const updated = changesOf(result) > 0
  if (updated) await afterScheduleWrite(taskId)
  return updated
}

// ============================================================================
// Delete Operations
// ============================================================================

/** Update a pending/paused task in place, preserving its execution history. */
export async function patchScheduledTask(
  taskId: string,
  patch: ScheduledTaskPatch,
): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (!task || (task.status !== 'pending' && task.status !== 'paused')) return false

  const updates: { scheduleExpression?: string; nextExecutionAt?: Date; prompt?: string } = {}
  if (patch.prompt !== undefined) updates.prompt = patch.prompt
  if (patch.scheduleExpression !== undefined) {
    updates.scheduleExpression = patch.scheduleExpression
    const timezone = task.timezone || undefined
    updates.nextExecutionAt = task.scheduleType === 'at'
      ? parseAtSyntax(patch.scheduleExpression, timezone)
      : getNextCronTime(patch.scheduleExpression, timezone)
  }
  if (Object.keys(updates).length === 0) return false

  const result = await db
    .update(scheduledTasks)
    .set(updates)
    .where(and(
      eq(scheduledTasks.id, taskId),
      inArray(scheduledTasks.status, ['pending', 'paused']),
    ))

  const patched = changesOf(result) > 0
  // Only a new time moves the wakeup; a new prompt is read when it fires.
  if (patched && updates.nextExecutionAt) await afterScheduleWrite(taskId)
  return patched
}

/**
 * Update a scheduled task's prompt (the instructions executed when the task runs).
 * Allowed for pending or paused tasks.
 */
export async function updateTaskPrompt(
  taskId: string,
  prompt: string,
): Promise<boolean> {
  return patchScheduledTask(taskId, { prompt })
}

/**
 * Update a scheduled task's display name.
 * Allowed for pending or paused tasks.
 */
export async function updateTaskName(
  taskId: string,
  name: string,
): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (!task || (task.status !== 'pending' && task.status !== 'paused')) return false

  const result = await db
    .update(scheduledTasks)
    .set({ name })
    .where(eq(scheduledTasks.id, taskId))

  return changesOf(result) > 0
}

/**
 * Update a recurring task's schedule expression and recalculate next execution time.
 */
export async function updateScheduleExpression(
  taskId: string,
  scheduleExpression: string
): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (
    !task ||
    (task.status !== 'pending' && task.status !== 'paused') ||
    task.scheduleType !== 'cron'
  )
    return false

  return patchScheduledTask(taskId, { scheduleExpression })
}

/**
 * Record that a task was run manually (bump counts without changing schedule).
 */
export async function recordManualExecution(
  taskId: string,
  sessionId: string
): Promise<void> {
  const task = await getScheduledTask(taskId)
  if (!task) return

  await db
    .update(scheduledTasks)
    .set({
      lastExecutedAt: new Date(),
      lastSessionId: sessionId,
      executionCount: task.executionCount + 1,
      // The manual run is now the previous run the guard watches.
      consecutiveSkips: 0,
      lastSkippedAt: null,
    })
    .where(eq(scheduledTasks.id, taskId))
}

/**
 * Update a task's runtime options (model, effort, and/or speed).
 * Pass null to clear a field back to the global default.
 */
export async function updateTaskRuntimeOptions(
  taskId: string,
  options: Partial<StoredRuntimeOptions>,
): Promise<boolean> {
  const task = await getScheduledTask(taskId)
  if (!task || (task.status !== 'pending' && task.status !== 'paused')) return false

  const updates = await storedRuntimeOptionsUpdate(options, task, async () => (await getSettings()).llmDefault?.llmProviderId)

  const result = await db
    .update(scheduledTasks)
    .set(updates)
    .where(eq(scheduledTasks.id, taskId))

  return changesOf(result) > 0
}

/**
 * Delete a scheduled task (hard delete)
 */
export async function deleteScheduledTask(taskId: string): Promise<boolean> {
  const result = await db
    .delete(scheduledTasks)
    .where(eq(scheduledTasks.id, taskId))

  const deleted = changesOf(result) > 0
  if (deleted) await afterScheduleWrite(taskId)
  return deleted
}
