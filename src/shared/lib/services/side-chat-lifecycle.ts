import type { AgentOperations } from '@shared/lib/agent-actor'

export function sessionLifecycleKey(id: string): string {
  return 'session-lifecycle:' + id
}

/**
 * Coordinate writes with deletion on the actor that owns the session index.
 * A parent may take its children's locks while deleting them. A child writer
 * must never acquire the parent's lock while holding its own.
 */
export async function withSessionLifecycle<T>(
  actor: AgentOperations,
  sessionId: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = sessionLifecycleKey(sessionId)
  const token = await actor.locks.acquire(key)
  try {
    return await action()
  } finally {
    await actor.locks.release(key, token)
  }
}
