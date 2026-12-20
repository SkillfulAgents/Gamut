import { createContext, useContext } from 'react'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import type { ApiMessage } from '@shared/lib/types/api'

// Apart from the provider, which reaches the drawer: a chip kind reads this while
// `composer-chips.ts` is still building its list, and the drawer imports that list.

/** What the main chat's messages need to show and open the session's threads. */
export interface ThreadContextValue {
  /** The session's threads under the message each one is on. */
  threadsByAnchor: ReadonlyMap<string, SessionThread[]>
  /** False for a viewer: threads open read-only and none can be started. */
  canReply: boolean
  openThread: (threadId: string) => void
  /** The threads on one message. */
  openThreadList: (anchorMessageUuid: string) => void
  /** A thread on this message that its first reply creates. */
  startThread: (message: ApiMessage) => void
}

export const ThreadContext = createContext<ThreadContextValue | null>(null)

/** Null outside a session's own chat: a read-only mirror, an embedded transcript. */
export function useThreads() { return useContext(ThreadContext) }
