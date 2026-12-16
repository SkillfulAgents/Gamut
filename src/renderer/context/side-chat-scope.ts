import { createContext, useCallback, useContext } from 'react'

// Keep cache keys, pending requests and optimistic messages keyed by the actual
// session ID. Only the transport needs the parent and child together.
export const SideChatScope = createContext<{ parent: string; child: string } | null>(null)

/** Thread replies go through the discussion, never a direct session send. */
export function useIsThreadSession(sessionId: string) {
  return useContext(SideChatScope)?.child === sessionId
}

export function useSessionPath() {
  const scope = useContext(SideChatScope)
  const parent = scope?.parent
  const child = scope?.child
  return useCallback(
    (id: string) =>
      parent && child === id
        ? encodeURIComponent(parent) + '/side-chats/' + encodeURIComponent(id)
        : encodeURIComponent(id),
    [parent, child],
  )
}
