/**
 * The kinds of thing a session can wait on, one entry each. A new kind is its
 * case in `waitOnSchema`, its spec here, and nothing in the app's views: they
 * list what `describe` says. See docs/session-waits.md.
 */
import type { ApiSessionWait } from '@shared/lib/types/api'
import type { SessionRef, SessionWait, WaitKind } from '@shared/lib/session-waits'
import { hostScriptWaits } from '@shared/lib/host/script-waits'
import { agentSessionWaits } from '../x-agent/wait-notices'

export interface WaitKindSpec<K extends WaitKind> {
  /** The wait as its session's views list it. */
  describe(wait: SessionWait<K>): Omit<ApiSessionWait, 'id' | 'kind'>
  /** Looks again at what these waits are on, and tells a waiter whose wait is over by now. */
  look(waits: SessionWait<K>[]): Promise<void>
  /** Before the sweep's look, with every open wait of the kind. */
  beforeSweep?(waits: SessionWait<K>[]): void
  /**
   * The person stopped the wait, and its row is gone: end what is the wait's
   * own to end. `withSession`: everything in the session is being stopped, and
   * a message sent now would be thrown away with it. `sessionStopped` follows.
   */
  stopped?(wait: SessionWait<K>, withSession: boolean): void
  /** The stop of everything in this session, waits included, is through. */
  sessionStopped?(waiter: SessionRef): void
  /** This session, or with no session id this agent, is deleted: end what was started for it, whether or not a row says so. */
  waiterDeleted?(waiter: { agentSlug: string; sessionId?: string }): void
}

export const WAIT_KINDS: { [K in WaitKind]: WaitKindSpec<K> } = {
  'agent-session': agentSessionWaits,
  'host-script': hostScriptWaits,
}

/** The spec of this wait's kind, taking this wait. */
export function kindOf<K extends WaitKind>(wait: SessionWait<K>): WaitKindSpec<K> {
  return WAIT_KINDS[wait.on.kind as K] as WaitKindSpec<K>
}
