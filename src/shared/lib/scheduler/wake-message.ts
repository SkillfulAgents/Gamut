import type { SessionWait } from '@shared/lib/session-waits'
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'

/**
 * Build the system message delivered when a session wake fires. The [SYSTEM]
 * prefix renders it as a system message and keeps it from counting as a human
 * message (so it never promotes an automated session to the interactive
 * eviction class). The agent's own note is echoed back verbatim.
 *
 * Shared by the scheduler's wake branch and the run-now ("Run now") route so
 * both deliver the same shape.
 */
export function buildWakeMessage(
  task: SessionWait<'wake'>,
  trigger: 'scheduled' | 'manual' = 'scheduled'
): string {
  const scheduledFor = `${new Date(task.wakeAt).toISOString()}${task.timezone ? ` (${task.timezone})` : ''}`
  const intro =
    trigger === 'manual'
      ? `This session is resuming now — the user chose to wake it early (it was scheduled to resume at ${scheduledFor}).`
      : `This session is resuming as scheduled. You asked (on ${task.createdAt.toISOString()}) to be woken at ${scheduledFor}.`
  return `${SYSTEM_MESSAGE_PREFIX}${intro}\nYour note: ${task.note}`
}
