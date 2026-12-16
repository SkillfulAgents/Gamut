import { sessionWaits } from '.'
import { ofKind, onKey, type SessionWait, type SessionWaitData } from './session-wait-schema'

export type UserRequestWaitData = SessionWaitData<'user-request'>
export type UserRequestWait = SessionWait<'user-request'>

/** A session waiting on a person's answer to its request: one row per request. */
export const userRequestWaits = {
  /** Opens the wait; one already open for the request is kept, and returned with any answer on it. */
  async open({ waiter, request }: Pick<UserRequestWaitData, 'waiter' | 'request'>): Promise<UserRequestWait | null> {
    return ofKind([await sessionWaits.open({ waiter, on: { kind: 'user-request', agentSlug: waiter.agentSlug, requestId: request.id }, request })], 'user-request')[0] ?? null
  },

  async get(agentSlug: string, requestId: string): Promise<UserRequestWait | null> {
    return (await sessionWaits.waitingOn('user-request', onKey({ kind: 'user-request', agentSlug, requestId })))[0] ?? null
  },

  /** The session's waits, or with no session the agent's. */
  async heldBy(agentSlug: string, sessionId?: string): Promise<UserRequestWait[]> {
    const waits = sessionId ? await sessionWaits.heldBy({ type: 'session', agentSlug, sessionId }) : await sessionWaits.touching(agentSlug)
    return ofKind(waits, 'user-request')
  },

  async all(): Promise<UserRequestWait[]> {
    return ofKind(await sessionWaits.all(), 'user-request')
  },
}
