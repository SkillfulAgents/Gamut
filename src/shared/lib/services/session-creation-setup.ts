import { randomUUID } from 'node:crypto'
import type { AgentOperations } from '@shared/lib/agent-actor'
import type { SessionMetadata } from '@shared/lib/types/agent'

type Receipt = NonNullable<SessionMetadata['creationSetup']>
export class ThreadAcceptancePending extends Error {}

type Start = (initialMessageUuid: string, receipt?: Receipt) => Promise<{ id: string }>

/** The session index records acceptance in the same operation that starts the turn. */
export async function startWithCreationSetup(
  actor: AgentOperations,
  options: {
    userId: string
    requestId?: string
    sideChat?: {
      parentSessionId: string
      anchorMessageUuid: string
      discussionId: string
      reconcile(id: string, uuid: string): Promise<boolean | 'retry'>
    }
  },
  start: Start,
) {
  const initialMessageUuid = randomUUID()
  if (!options.requestId) {
    const { id } = await start(initialMessageUuid)
    return { id, initialMessageUuid, replayed: false }
  }

  // Independent sibling requests can start in parallel. Only retries share this lock.
  const scope = options.sideChat
  const key = scope
    ? 'creation:side:' + JSON.stringify([scope.parentSessionId, options.userId, options.requestId])
    : 'creation:first-session'
  const lock = await actor.locks.acquire(key)
  try {
    const sessions = Object.entries(
      scope ? await actor.sessions.readMetadata(scope.parentSessionId) : await actor.sessions.readMetadata(),
    )
    for (const [id, { creationSetup, sideChat }] of sessions) {
      if (sideChat?.parentSessionId !== scope?.parentSessionId) continue
      const sameRequest = creationSetup?.requestId === options.requestId && creationSetup.userId === options.userId
      // A crash between container acceptance and linking the discussion can
      // leave a receipt here. A different mention must not fork a second child.
      if (scope?.discussionId && sideChat?.discussionId === scope.discussionId && !sameRequest) {
        throw new Error('Discussion already reserved')
      }
      if (sameRequest) {
        if (sideChat?.anchorMessageUuid !== scope?.anchorMessageUuid || sideChat?.discussionId !== scope?.discussionId)
          throw new Error('Request already used on another answer')
        if (sideChat?.pending) {
          const accepted = await scope?.reconcile(id, creationSetup.initialMessageUuid)
          if (accepted === 'retry') continue
          if (!accepted) {
            throw new ThreadAcceptancePending('Thread acceptance pending')
          }
          return { id, initialMessageUuid: creationSetup.initialMessageUuid, replayed: true, recovered: true }
        }
        return { id, initialMessageUuid: creationSetup.initialMessageUuid, replayed: true }
      }
    }
    const { id } = await start(initialMessageUuid, {
      userId: options.userId,
      requestId: options.requestId,
      initialMessageUuid,
    })
    return { id, initialMessageUuid, replayed: false }
  } finally {
    await actor.locks.release(key, lock)
  }
}
