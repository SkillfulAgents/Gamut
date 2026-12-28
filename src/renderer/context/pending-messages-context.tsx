import { createContext, useContext, useMemo, useReducer, useState, type ReactNode } from 'react'
import type { PendingMessage } from '@renderer/components/messages/pending-message'
import type { SessionUsage } from '@shared/lib/types/agent'

// An unfinished POST belongs to this window, including while the person
// is on Home. Its callback must still reach a later mount of AgentShell.
// Keep the copies inside the signed-in tree, never across sign-outs.
interface OutgoingMessages {
  pendingBySession: Map<string, PendingMessage[]>
  pendingVersion: number
  notify: () => void
}

const OutgoingContext = createContext<OutgoingMessages | null>(null)

export function OutgoingMessagesProvider({ children }: { children: ReactNode }) {
  const [pendingBySession] = useState(() => new Map<string, PendingMessage[]>())
  const [pendingVersion, notify] = useReducer((n: number) => n + 1, 0)
  const value = useMemo(() => ({ pendingBySession, pendingVersion, notify }), [pendingBySession, pendingVersion])
  return <OutgoingContext.Provider value={value}>{children}</OutgoingContext.Provider>
}

export function useOutgoingMessages() {
  const messages = useContext(OutgoingContext)
  if (!messages) throw new Error('useOutgoingMessages requires OutgoingMessagesProvider')
  return messages
}

/**
 * AgentShell binds the outgoing message callbacks to the active session.
 * The value stays one object while its callbacks and the store's content stay
 * the same: it changes when a pending message is added, updated or removed, not
 * on every AgentShell render. What changes more often than that (the stream's
 * context usage) has its own context below, so reading this one does not
 * subscribe a component to it.
 */
export interface PendingMessagesContextValue {
  getPendingMessages: (sessionId: string | null) => PendingMessage[]
  onMessageSent: (content: string, localId: string, queued: boolean) => void
  onMessageUuidAssigned: (localId: string, uuid: string, queued: boolean) => void
  onPendingMessageAppeared: (localId: string) => void
  /** `voiceMode` opens the new session's composer listening, with no ghost for the notice that started it. */
  onSessionCreated: (sessionId: string, initialMessage: string, messageUuid: string, options?: { voiceMode?: boolean; replace?: boolean }) => void
  clearPendingMessagesForSession: (sessionId: string) => void
}

const PendingMessagesContext = createContext<PendingMessagesContextValue | null>(null)

export const PendingMessagesProvider = PendingMessagesContext.Provider

export function usePendingMessages(): PendingMessagesContextValue {
  const ctx = useContext(PendingMessagesContext)
  if (!ctx) throw new Error('usePendingMessages must be used within an AgentShell')
  return ctx
}

/**
 * The live stream's context usage for the session in the URL; null when the
 * stream has reported none. AgentShell provides it from holder #1 of the
 * stream, so it survives across the agent's sub-views. It changes with every
 * `context_usage` event, several times a turn, so only what shows it reads it.
 */
const StreamContextUsageContext = createContext<SessionUsage | null>(null)

export const StreamContextUsageProvider = StreamContextUsageContext.Provider

export function useStreamContextUsage(): SessionUsage | null {
  return useContext(StreamContextUsageContext)
}
