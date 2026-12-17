import type { SessionMetadataMap } from '@shared/lib/types/agent'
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

/**
 * Recheck the scheduler's snapshot under the lifecycle locks. A new child,
 * star, reply or pending invocation protects the whole family. A missing lock
 * also protects it. The parent is always the last transcript to remove.
 */
export function retentionGroups(
  candidates: readonly string[],
  metadata: SessionMetadataMap,
  recentlyDiscussed: readonly string[],
): string[][] {
  const protectedIds = new Set(recentlyDiscussed)
  const eligible = new Set(candidates.filter(id =>
    !protectedIds.has(id) && !metadata[id]?.starred && !metadata[id]?.sideChat?.pending,
  ))
  const groups = new Map<string, string[]>()
  for (const id of eligible) {
    if (!metadata[id]?.sideChat) groups.set(id, [])
  }
  for (const [id, { sideChat }] of Object.entries(metadata)) {
    if (!sideChat) continue
    if (!eligible.has(id)) groups.delete(sideChat.parentSessionId)
    else groups.get(sideChat.parentSessionId)?.push(id)
  }
  return Array.from(groups, ([parent, children]) => [...children, parent])
}
