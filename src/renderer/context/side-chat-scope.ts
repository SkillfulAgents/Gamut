import { createContext, useContext } from 'react'

// The drawer renders child messages while citations still target the parent.
export const SideChatScope = createContext<{ parent: string; child: string } | null>(null)

/** Thread replies go through the discussion, never a direct session send. */
export function useIsThreadSession(sessionId: string) {
  return useContext(SideChatScope)?.child === sessionId
}
