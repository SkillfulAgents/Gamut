import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useSessionThreads } from '@renderer/hooks/use-session-threads'
import type { SessionThread } from '@renderer/hooks/session-threads-schema'
import type { ApiMessage } from '@shared/lib/types/api'
import type { SessionTray } from '@renderer/components/tray/session-tray'
import { useSessionTray } from './session-tray-context'

/** What the main chat's messages need to show and open the session's threads. */
export interface ThreadContextValue {
  /** The session's threads under the message each one is on. */
  threadsByAnchor: ReadonlyMap<string, SessionThread[]>
  /** False for a viewer: threads open read-only and none can be started. */
  canReply: boolean
  openThread: (threadId: string) => void
  /** Every thread, or those on one message. */
  openThreadList: (anchorMessageUuid?: string) => void
  /** A thread on this message that its first reply creates. */
  startThread: (message: ApiMessage) => void
}

const ThreadContext = createContext<ThreadContextValue | null>(null)

/** Null outside a session's own chat: in the thread drawer, a read-only mirror, an embedded transcript. */
export function useThreads() { return useContext(ThreadContext) }

/** A thread's own messages take no threads: a thread of a thread is not offered. */
export function WithoutThreads({ children }: { children: ReactNode }) {
  return <ThreadContext.Provider value={null}>{children}</ThreadContext.Provider>
}

interface ThreadProviderProps {
  agentSlug: string
  /** Null until the first message creates the session. */
  sessionId: string | null
  canReply: boolean
  children: ReactNode
}

/** Threads for a session's own chat. Without a drawer to open them in there are none to offer. */
export function ThreadProvider(props: ThreadProviderProps) {
  const tray = useSessionTray()
  return tray ? <SessionThreads {...props} tray={tray} /> : props.children
}

function SessionThreads({ agentSlug, sessionId, canReply, tray, children }: ThreadProviderProps & { tray: SessionTray }) {
  const { data: threads } = useSessionThreads(agentSlug, sessionId)

  // A notification's link (`?thread=<child id>`): the drawer opens on that thread once, then the URL drops it.
  const navigate = useNavigate()
  const routeSearch: { thread?: unknown } = useSearch({ strict: false })
  const linkedThreadId = sessionId && typeof routeSearch.thread === 'string' ? routeSearch.thread : undefined
  useEffect(() => {
    if (!linkedThreadId) return
    tray.openUtility('threads', { view: 'thread', threadId: linkedThreadId })
    void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, thread: undefined }), replace: true })
  }, [linkedThreadId, tray, navigate])

  const value = useMemo<ThreadContextValue | null>(() => {
    if (!sessionId) return null
    const threadsByAnchor = new Map<string, SessionThread[]>()
    for (const thread of threads ?? []) {
      const siblings = threadsByAnchor.get(thread.anchorMessageUuid)
      if (siblings) siblings.push(thread)
      else threadsByAnchor.set(thread.anchorMessageUuid, [thread])
    }
    return {
      threadsByAnchor,
      // No Reply until the list has answered: a server that predates threads has none to start.
      canReply: canReply && threads !== undefined,
      openThread: (threadId) => tray.openUtility('threads', { view: 'thread', threadId }),
      openThreadList: (anchorMessageUuid) => tray.openUtility('threads', anchorMessageUuid ? { view: 'list', anchorMessageUuid } : null),
      // The key is the new thread's identity in the drawer until it has an id, and after: the composer that created it stays mounted.
      startThread: (message) => tray.openUtility('threads', { view: 'new', key: crypto.randomUUID(), anchor: message }),
    }
  }, [sessionId, threads, canReply, tray])

  // One tree position with or without a session: the composer under it adopts the session its first message creates.
  return <ThreadContext.Provider value={value}>{children}</ThreadContext.Provider>
}
